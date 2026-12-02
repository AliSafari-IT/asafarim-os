/**
 * deploy/session-store against records written by the REAL runtime and store (#448, AUTH-P1-R06), on real Redis:
 *  - the inventory classifies current-format (0.2.0 and this checkout) and legacy (0.1.3) records correctly;
 *  - after a reset, an in-flight sign-in (its flow) cannot create a session, a reset session is gone, and the logout
 *    markers kept by the reset still refuse a session for the ended provider session.
 * Unit-level provider (the fake OIDC client); Redis is real. Needs IDENTITY_TEST_REDIS_URL (CI). Logical DB 7.
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InvalidStateError, newId } from "../src/index.ts";
import { createSessionRuntime } from "../src/session.ts";
import { createRedisStore } from "../src/stores/redis.ts";
import { createRedisStore as store013 } from "./fixtures/historical/redis-store-0.1.3.ts";
import { BOUNDS, ORIGIN, clock, fakeOidc, signIn } from "./helpers.ts";
import { session } from "./store-contract.ts";

const URL_ = process.env.IDENTITY_TEST_REDIS_URL;
if (process.env.CI && !URL_) throw new Error("IDENTITY_TEST_REDIS_URL must be set in CI");

const toolPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "deploy",
  "session-store",
  "session-store.mjs",
);

interface Tool {
  connect(url: string): Promise<{ call: (...a: unknown[]) => Promise<unknown>; close(): void; db: number }>;
  inventory(
    c: unknown,
    o: { prefix: string; allowlist: string[]; passes?: number },
  ): Promise<{
    sessions: Record<string, number>;
    keys: Record<string, number>;
  }>;
  reset(
    c: unknown,
    o: {
      prefix: string;
      allowlist: string[];
      execute?: boolean;
      confirm?: string;
      writersStopped?: string;
      lockCheck?: () => void;
    },
  ): Promise<{ acknowledgedDeleted?: number }>;
}

describe.skipIf(!URL_)("deploy/session-store against real runtime records", () => {
  const u = new URL(URL_ ?? "redis://x:1/7");
  u.pathname = "/7";
  const SECRET = randomBytes(32).toString("base64url");
  const PREFIX = `tool-${randomBytes(3).toString("hex")}:central-auth:app`;
  const allowlist = [PREFIX];
  // The deploy-lock check is tested in deploy/session-store/session-store.test.mjs; here the writer (the runtime) is
  // simply not making requests while the reset runs.
  const EXECUTE = {
    prefix: PREFIX,
    allowlist,
    execute: true,
    confirm: PREFIX,
    writersStopped: PREFIX,
    lockCheck: () => {},
  };
  let redis: Redis;
  let tool: Tool;
  let client: Awaited<ReturnType<Tool["connect"]>>;

  beforeAll(async () => {
    redis = new Redis(u.href);
    tool = (await import(pathToFileURL(toolPath).href)) as Tool;
    client = await tool.connect(u.href);
  });
  afterAll(async () => {
    const keys = await redis.keys(`${PREFIX}*`);
    if (keys.length) await redis.del(...keys);
    client.close();
    redis.disconnect();
  });

  it("classifies records written by the current store as current_piat and by 0.1.3 as legacy_iat_only", async () => {
    const now = Date.now();
    const cur = createRedisStore({ redis, secret: SECRET, prefix: PREFIX });
    const old = (store013 as unknown as typeof createRedisStore)({ redis, secret: SECRET, prefix: PREFIX });
    await cur.create(newId(), session({ providerIssuedAt: Math.floor(now / 1000) }, now), { now });
    await cur.create(newId(), session({ providerIssuedAt: Math.floor(now / 1000) }, now), { now });
    await old.create(newId(), session({}, now), { now });
    const inv = await tool.inventory(client, { prefix: PREFIX, allowlist, passes: 2 });
    expect(inv.sessions).toMatchObject({ current_piat: 2, legacy_iat_only: 1, malformed: 0, piat_invalid: 0 });
    await tool.reset(client, EXECUTE);
  });

  it("after a reset: an in-flight sign-in cannot create a session, reset sessions are gone, and kept logout markers still apply", async () => {
    const c = clock(Date.now());
    const { client: oidc, state } = fakeOidc(c);
    const store = createRedisStore({ redis, secret: SECRET, prefix: PREFIX });
    const runtime = createSessionRuntime({
      oidc,
      store,
      flows: store,
      bounds: BOUNDS,
      origin: ORIGIN,
      deps: { now: c.now },
    });

    const existing = await signIn(runtime); // a signed-in browser (provider session sid-1)
    state.logoutToken = { jti: `j-${newId()}`, iat: Math.floor(c.now() / 1000), sid: "sid-1" };
    await runtime.backchannelLogout("valid-logout-token"); // its provider session ended: a marker for sid-1
    expect(await runtime.current(existing.sessionId)).toBeNull();

    state.sid = "sid-2";
    const live = await signIn(runtime); // another browser, still signed in
    const started = await runtime.start(); // and a sign-in half-way: flow stored, callback not yet received
    const stateParam = new URL(started.redirect).searchParams.get("state")!;

    // The app (this runtime) makes no request during the reset: writers are stopped, as the runbook requires. Deleting
    // stored flows cannot cancel a callback that already consumed its flow; only stopping the app does that.
    const rep = await tool.reset(client, EXECUTE);
    expect(rep.acknowledgedDeleted).toBeGreaterThanOrEqual(2); // at least the live session and the pending flow

    expect(await runtime.current(live.sessionId)).toBeNull(); // reset sessions are gone: sign in again
    await expect(
      runtime.callback({
        query: new URLSearchParams({ code: "good-code", state: stateParam }),
        flowId: started.flowId,
      }),
    ).rejects.toBeInstanceOf(InvalidStateError); // the in-flight sign-in cannot complete into a session
    const after = await tool.inventory(client, { prefix: PREFIX, allowlist });
    expect(after.keys.s).toBe(0);
    expect(after.keys.m_sid).toBe(1); // the logout marker was kept ...

    state.sid = "sid-1"; // ... so a late session for the ended provider session is still refused
    await expect(signIn(runtime)).rejects.toThrow();
    state.sid = "sid-3"; // and a genuinely new sign-in works
    const fresh = await signIn(runtime);
    expect(await runtime.current(fresh.sessionId)).not.toBeNull();
  });
});
