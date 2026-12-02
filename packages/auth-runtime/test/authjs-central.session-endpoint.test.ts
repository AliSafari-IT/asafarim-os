/**
 * AUTH-P1-R02 F2: the central adapter through Auth.js's REAL session request/response path. `Auth()` from the
 * repository's pinned @auth/core (0.41.3) answers `GET /api/auth/session` with our config and a session cookie
 * encoded by @auth/core's own `encode`. In that version a callback that throws makes the session action log
 * JWTSessionError and DELETE the browser cookie (`sessionStore.clean()`), which is why every retryable runtime error must
 * be handled inside the jwt callback.
 *
 * The provider is the unit tests' fake OIDC client (no network): this proves the adapter's cookie handling, not a sign-in.
 */
import { Auth, type AuthConfig } from "@auth/core";
import { encode } from "@auth/core/jwt";
import { afterEach, describe, expect, it, vi } from "vitest";
import { centralAuth, centralAuthConfig, centralSessionCookieName } from "../src/authjs-central.ts";
import { rolesClaim } from "../src/authz.ts";
import { AuthorizationUnavailableError, IdentityUnavailableError, RefreshBusyError } from "../src/errors.ts";
import { createSessionRuntime } from "../src/session.ts";
import { createMemoryStore } from "../src/stores/memory.ts";
import type { SessionStore } from "../src/types.ts";
import { BOUNDS, CLIENT_ID, ISSUER, ORIGIN, clock, fakeOidc } from "./helpers.ts";

const SECRET = "s".repeat(48);
const COOKIE = centralSessionCookieName(CLIENT_ID);

afterEach(() => vi.restoreAllMocks());

function setup(o: { wrapStore?: (s: SessionStore) => SessionStore; leaseMs?: number; realSleep?: boolean } = {}) {
  const c = clock(Date.now());
  vi.spyOn(Date, "now").mockImplementation(c.now);
  const provider = fakeOidc(c);
  const memory = createMemoryStore({ clock: c.now });
  const store = o.wrapStore ? o.wrapStore(memory) : memory;
  const mapping = { fail: false };
  const runtime = createSessionRuntime({
    origin: ORIGIN,
    oidc: provider.client,
    store,
    flows: memory,
    bounds: { ...BOUNDS, idleMs: null, ...(o.leaseMs ? { refreshLeaseMs: o.leaseMs } : {}) },
    hooks: {
      refreshAuthorization: async ({ claims }) => {
        if (mapping.fail) throw new Error("the app's grant service is down");
        return { roles: rolesClaim(claims) };
      },
    },
    deps: { now: c.now, ...(o.realSleep ? {} : { sleep: async () => {} }) },
  });
  const config = centralAuthConfig({ issuer: ISSUER, clientId: CLIENT_ID, secret: SECRET }, () => runtime, {
    exposeAuthorization: (a) => ({ roles: (a as { roles?: string[] } | undefined)?.roles ?? [] }),
  });
  const authConfig = {
    ...config,
    basePath: "/api/auth",
    logger: { error: () => {}, warn: () => {} },
  } as unknown as AuthConfig;

  /** A signed-in browser: the jwt callback after a verified exchange, encoded into the cookie the way Auth.js does. */
  async function browserCookie() {
    const token = await config.callbacks.jwt({
      token: { sub: "subject-1", name: "Person" },
      profile: {
        sub: "subject-1",
        iss: ISSUER,
        auth_time: Math.floor(c.now() / 1000),
        iat: Math.floor(c.now() / 1000),
        sid: "browser-1",
      },
      account: { access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 600 },
    });
    const value = await encode({ token: token!, secret: SECRET, salt: COOKIE, maxAge: config.session.maxAge });
    return `${COOKIE}=${value}`;
  }

  async function getSession(cookie: string) {
    const res = await Auth(new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie } }), authConfig);
    const setCookies = res.headers.getSetCookie();
    const deleted = setCookies.some(
      (h) =>
        h.startsWith(`${COOKIE}=`) &&
        (/max-age=0/i.test(h) || /expires=Thu, 01 Jan 1970/i.test(h) || h.startsWith(`${COOKIE}=;`)),
    );
    const renewed = setCookies.find((h) => h.startsWith(`${COOKIE}=`) && !/max-age=0/i.test(h));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> | null, deleted, renewed };
  }
  return { c, provider, mapping, runtime, browserCookie, getSession };
}

describe("AUTH-P1-R02 F2: central Auth.js sessions survive retryable runtime failures", () => {
  it("baseline: the session endpoint shows the runtime's current roles and renews the cookie", async () => {
    const { provider, browserCookie, getSession } = setup();
    provider.state.roles = ["admin"];
    const r = await getSession(await browserCookie());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ user: { id: "subject-1", roles: ["admin"] } });
    expect(r.deleted).toBe(false);
  });

  it("a transient authorization-mapping failure exposes no user or roles and does NOT delete the cookie; after recovery the same cookie works without another sign-in", async () => {
    const { provider, mapping, c, browserCookie, getSession } = setup();
    provider.state.roles = ["admin"];
    const cookie = await browserCookie();
    expect((await getSession(cookie)).body).toMatchObject({ user: { roles: ["admin"] } });

    c.advance(BOUNDS.revalidateMs + 1);
    mapping.fail = true;
    const down = await getSession(cookie);
    expect(down.status).toBe(200);
    expect(down.deleted, "the browser cookie must survive a retryable failure").toBe(false);
    expect(down.body?.user).toBeUndefined();
    expect(down.body?.error).toBe("AuthorizationUnavailable");
    expect(JSON.stringify(down.body)).not.toContain("admin");

    mapping.fail = false;
    const back = await getSession(cookie); // the SAME browser cookie, no sign-in
    expect(back.deleted).toBe(false);
    expect(back.body).toMatchObject({ user: { id: "subject-1", roles: ["admin"] } });
    expect(back.body?.error).toBeUndefined();
  });

  it("authorization that expired during its refresh (F1) is handled the same way: no privileges, cookie kept", async () => {
    const { provider, c, browserCookie, getSession } = setup();
    provider.state.roles = ["admin"];
    const cookie = await browserCookie();
    await getSession(cookie);
    c.advance(BOUNDS.revalidateMs + 1);
    provider.state.userinfoGate = async () => {
      c.advance(61_000); // the provider answers 61 s later
    };
    const slow = await getSession(cookie);
    expect(slow.deleted).toBe(false);
    expect(slow.body?.user).toBeUndefined();
    expect(slow.body?.error).toBe("AuthorizationUnavailable");
    provider.state.userinfoGate = undefined;
    expect((await getSession(cookie)).body).toMatchObject({ user: { roles: ["admin"] } });
  });

  it("a session lock that stays busy (retryable) keeps the cookie and exposes no user", async () => {
    let busy = false;
    const { provider, c, browserCookie, getSession } = setup({
      wrapStore: (s) => ({ ...s, acquireRefresh: async (...a) => (busy ? null : s.acquireRefresh(...a)) }),
    });
    provider.state.roles = ["admin"];
    const cookie = await browserCookie();
    await getSession(cookie);
    c.advance(BOUNDS.revalidateMs + 1);
    busy = true;
    const r = await getSession(cookie);
    expect(r.deleted).toBe(false);
    expect(r.body?.user).toBeUndefined();
    expect(r.body?.error).toBe("SessionBusy");
    busy = false;
    expect((await getSession(cookie)).body).toMatchObject({ user: { roles: ["admin"] } });
  });

  it("a lost refresh lease during the authorization read (RefreshOwnershipLostError) keeps the cookie, exposes no user, and recovers", async () => {
    let renewOk = true;
    // A 60 ms lease is renewed every 20 ms; the read below is held for 150 ms, so a failed renewal loses the lease.
    const { provider, c, browserCookie, getSession } = setup({
      leaseMs: 60,
      realSleep: true,
      wrapStore: (s) => ({ ...s, renewRefresh: async (...a) => (renewOk ? s.renewRefresh(...a) : false) }),
    });
    provider.state.roles = ["admin"];
    const cookie = await browserCookie();
    await getSession(cookie);
    c.advance(BOUNDS.revalidateMs + 1);
    renewOk = false;
    provider.state.userinfoGate = () => new Promise((r) => setTimeout(r, 150));
    const lost = await getSession(cookie);
    expect(lost.deleted, "the cookie must survive a lost lease").toBe(false);
    expect(lost.body?.user).toBeUndefined();
    expect(lost.body?.error).toBe("SessionBusy");
    renewOk = true;
    provider.state.userinfoGate = undefined;
    const back = await getSession(cookie);
    expect(back.deleted).toBe(false);
    expect(back.body).toMatchObject({ user: { id: "subject-1", roles: ["admin"] } });
  });

  it("an identity outage keeps its existing behaviour (IdentityUnavailable, cookie kept)", async () => {
    const { provider, c, browserCookie, getSession } = setup();
    const cookie = await browserCookie();
    await getSession(cookie);
    c.advance(BOUNDS.revalidateMs + 1);
    provider.state.userinfo = "down";
    const r = await getSession(cookie);
    expect(r.deleted).toBe(false);
    expect(r.body?.error).toBe("IdentityUnavailable");
  });

  it("a genuinely ended session is still signed out (the cookie is cleared): retryable handling does not hide revocation", async () => {
    const { provider, c, browserCookie, getSession } = setup();
    const cookie = await browserCookie();
    await getSession(cookie);
    c.advance(BOUNDS.revalidateMs + 1);
    provider.state.userinfo = "reject";
    const r = await getSession(cookie);
    expect(r.body?.user).toBeUndefined();
    expect(r.deleted).toBe(true);
  });

  it("server guards get the matching typed error for each retryable state", async () => {
    const guard = (error: string) => centralAuth(async () => ({ user: undefined, error }))();
    await expect(guard("IdentityUnavailable")).rejects.toBeInstanceOf(IdentityUnavailableError);
    await expect(guard("AuthorizationUnavailable")).rejects.toBeInstanceOf(AuthorizationUnavailableError);
    await expect(guard("SessionBusy")).rejects.toBeInstanceOf(RefreshBusyError);
    await expect(centralAuth(async () => null)()).resolves.toBeNull();
  });
});
