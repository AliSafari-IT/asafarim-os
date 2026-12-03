/**
 * P2b (AUTH-P2-R01 § 3): the shared back-channel logout HTTP contract (src/backchannel.ts), used by the plain Node
 * adapter and, through `centralBackchannelLogoutHandler`, by Auth.js apps. The runtime is a fake here: the token
 * validation itself is covered by the session and real-provider tests; this file is about what goes over HTTP.
 */
import { describe, expect, it } from "vitest";
import { centralBackchannelLogoutHandler } from "../src/authjs-central.ts";
import { BACKCHANNEL_BODY_LIMIT, backchannelFailureStatus, backchannelLogoutHandler } from "../src/backchannel.ts";
import {
  IdentityUnavailableError,
  InvalidConfigError,
  LogoutReplayError,
  LogoutTokenInvalidError,
  RateLimitedError,
  StoreCorruptError,
  StoreUnavailableError,
  TokenValidationError,
} from "../src/errors.ts";

const URL_ = "https://app.example/api/auth/backchannel-logout";
const form = (body: string, headers: Record<string, string> = {}) =>
  new Request(URL_, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body,
  });

function fakeRuntime(impl: (token: string) => Promise<void> = async () => {}) {
  const seen: string[] = [];
  return {
    seen,
    runtime: { backchannelLogout: async (t: string) => (seen.push(t), impl(t)) },
  };
}

describe("back-channel logout over HTTP", () => {
  it("200 with an empty body and no-store, after the runtime applied the token", async () => {
    const f = fakeRuntime();
    const res = await backchannelLogoutHandler(() => f.runtime)(form("logout_token=abc.def.ghi"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("");
    expect(f.seen).toEqual(["abc.def.ghi"]);
  });

  it("never answers 200 before the store write finished", async () => {
    let release!: () => void;
    const written = new Promise<void>((r) => (release = r));
    let done = false;
    const f = fakeRuntime(() => written.then(() => void (done = true)));
    const pending = backchannelLogoutHandler(() => f.runtime)(form("logout_token=t"));
    let answered = false;
    void pending.then(() => (answered = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(answered).toBe(false);
    release();
    const res = await pending;
    expect(done).toBe(true);
    expect(res.status).toBe(200);
  });

  it("400 without exactly one non-empty logout_token; the runtime is not called", async () => {
    for (const body of ["", "logout_token=", "other=1", "logout_token=a&logout_token=b"]) {
      const f = fakeRuntime();
      const res = await backchannelLogoutHandler(() => f.runtime)(form(body));
      expect(res.status, body).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(f.seen).toEqual([]);
    }
  });

  it("405 with Allow: POST and no-store for every other method", async () => {
    const f = fakeRuntime();
    for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD"]) {
      const res = await backchannelLogoutHandler(() => f.runtime)(new Request(URL_, { method }));
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(res.headers.get("cache-control")).toBe("no-store");
      if (method !== "HEAD") expect(await res.text()).toBe("Method not allowed."); // the Node adapter's fixed text, kept
    }
    expect(f.seen).toEqual([]);
  });

  it("413 for a body over 16 KiB, whether declared or streamed; the runtime is not called", async () => {
    const f = fakeRuntime();
    const big = `logout_token=${"a".repeat(BACKCHANNEL_BODY_LIMIT)}`;
    expect((await backchannelLogoutHandler(() => f.runtime)(form(big))).status).toBe(413);
    const lying = form(big, { "content-length": "20" });
    expect((await backchannelLogoutHandler(() => f.runtime)(lying)).status).toBe(413);
    const streamed = new Request(URL_, {
      method: "POST",
      body: new ReadableStream({
        start(c) {
          for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode("x".repeat(4096)));
          c.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await backchannelLogoutHandler(() => f.runtime)(streamed)).status).toBe(413);
    // Exactly at the limit is read.
    const atLimit = `logout_token=${"a".repeat(BACKCHANNEL_BODY_LIMIT - "logout_token=".length)}`;
    expect((await backchannelLogoutHandler(() => f.runtime)(form(atLimit))).status).toBe(200);
    expect(f.seen).toHaveLength(1);
  });

  it("keeps the failure distinctions: 400 invalid/replayed, 429 budget, 503 retryable; no reason in the body", async () => {
    const cases: [unknown, number][] = [
      [new LogoutTokenInvalidError(), 400],
      [new LogoutReplayError(), 400],
      [new TokenValidationError("signature"), 400],
      [new RateLimitedError(), 429],
      [new IdentityUnavailableError(), 503],
      [new StoreUnavailableError(), 503],
      [new StoreCorruptError(), 503],
      [new InvalidConfigError("x"), 503],
      [new Error("socket hang up"), 503],
    ];
    for (const [err, status] of cases) {
      const logs: unknown[] = [];
      const f = fakeRuntime(async () => {
        throw err;
      });
      const res = await backchannelLogoutHandler(() => f.runtime, { log: (e) => logs.push(e) })(
        form("logout_token=secret.token.value"),
      );
      expect(res.status, String(err)).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
      expect(backchannelFailureStatus(err)).toBe(status);
      expect(JSON.stringify(logs)).not.toContain("secret.token.value");
      expect(logs[0]).toMatchObject({ event: "auth.backchannel_failed" });
    }
  });

  it("an unconfigured runtime (the getter throws) is 503, not a crash", async () => {
    const res = await backchannelLogoutHandler(() => {
      throw new Error("Central session storage is not configured");
    })(form("logout_token=t"));
    expect(res.status).toBe(503);
  });

  it("the runtime getter is called per request, so a lazily created runtime is shared, not copied", async () => {
    let calls = 0;
    const f = fakeRuntime();
    const handler = centralBackchannelLogoutHandler(() => (calls++, f.runtime));
    expect(calls).toBe(0);
    await handler(form("logout_token=a"));
    await handler(form("logout_token=b"));
    expect(calls).toBe(2);
    expect(f.seen).toEqual(["a", "b"]);
  });
});
