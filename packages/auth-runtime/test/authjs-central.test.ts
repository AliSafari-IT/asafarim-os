import { afterEach, describe, expect, it, vi } from "vitest";
import { centralAuth, centralAuthConfig, centralSessionView } from "../src/authjs-central.ts";
import { rolesClaim } from "../src/authz.ts";
import { createSessionRuntime } from "../src/session.ts";
import { createMemoryStore } from "../src/stores/memory.ts";
import { IdentityUnavailableError } from "../src/errors.ts";
import { BOUNDS, CLIENT_ID, ISSUER, ORIGIN, clock, fakeOidc } from "./helpers.ts";

afterEach(() => vi.useRealTimers());
function setup() {
  const c = clock(Date.now());
  vi.spyOn(Date, "now").mockImplementation(c.now);
  const provider = fakeOidc(c);
  const store = createMemoryStore({ clock: c.now });
  const runtime = createSessionRuntime({
    origin: ORIGIN,
    oidc: provider.client,
    store,
    flows: store,
    bounds: { ...BOUNDS, idleMs: null, revalidateMs: 1 },
    deps: { now: c.now },
  });
  const config = centralAuthConfig({ issuer: ISSUER, clientId: CLIENT_ID, secret: "x".repeat(40) }, () => runtime);
  async function login() {
    return (await config.callbacks.jwt({
      token: {},
      profile: {
        sub: "subject-1",
        iss: ISSUER,
        auth_time: Math.floor(c.now() / 1000),
        iat: Math.floor(c.now() / 1000),
        sid: "central-browser-1",
      },
      account: { access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 600 },
    }))!;
  }
  return { c, provider, runtime, config, login };
}
afterEach(() => vi.restoreAllMocks());
describe("central Auth.js adapter (verified exchange is supplied by Auth.js)", () => {
  it("rejects pre-migration cookies and requires verified issuer/auth_time", async () => {
    const { config } = setup();
    expect(await config.callbacks.jwt({ token: { sub: "subject-1", signedInAt: Date.now() / 1000 } })).toBeNull();
    expect(
      await config.callbacks.jwt({
        token: {},
        profile: { sub: "subject-1", iss: "https://evil.example" },
        account: { access_token: "x" },
      }),
    ).toBeNull();
  });
  it("keeps renewable credentials server-side and exposes only the existing public session", async () => {
    const { config, login } = setup();
    const token = await login();
    expect(token.centralSessionId).toEqual(expect.any(String));
    expect(JSON.stringify(token)).not.toMatch(/access-secret|refresh-secret/);
    const session = config.callbacks.session({ session: { user: {} }, token });
    expect(session).toEqual({ user: { id: "subject-1" } });
    expect(JSON.stringify(session)).not.toContain(token.centralSessionId as string);
  });
  it("rejects a linked app session on its next request after central revocation", async () => {
    const { config, login, c, provider } = setup();
    const token = await login();
    c.advance(10);
    provider.state.userinfo = "reject";
    expect(await config.callbacks.jwt({ token })).toBeNull();
  });
  it("fails closed during an outage, preserves the session and recovers without another sign-in", async () => {
    const { config, login, c, provider } = setup();
    const token = await login();
    c.advance(10);
    provider.state.userinfo = "down";
    const held = (await config.callbacks.jwt({ token }))!;
    const session = config.callbacks.session({ session: { user: {} }, token: held });
    expect(session.user).toBeUndefined();
    await expect(centralAuth(async () => session)()).rejects.toBeInstanceOf(IdentityUnavailableError);
    provider.state.userinfo = "ok";
    c.advance(10);
    expect((await config.callbacks.jwt({ token: held }))?.centralUnavailable).toBeUndefined();
  });
  it("serializes concurrent refreshes through the shared runtime", async () => {
    const { config, login, c, provider } = setup();
    const token = await login();
    c.advance(595_000);
    provider.state.refreshDelayMs = 20;
    const results = await Promise.all([
      config.callbacks.jwt({ token: { ...token } }),
      config.callbacks.jwt({ token: { ...token } }),
    ]);
    expect(results.every(Boolean)).toBe(true);
    expect(provider.state.refreshCalls).toBe(1);
  });
  it("uses central auth_time as the absolute bound, rather than restarting lifetime at app entry", async () => {
    const { config, c } = setup();
    const token = await config.callbacks
      .jwt({
        token: {},
        profile: {
          sub: "subject-1",
          iss: ISSUER,
          auth_time: Math.floor(c.now() / 1000) - 43201,
          iat: Math.floor(c.now() / 1000),
        },
        account: { access_token: "x", expires_in: 600 },
      })
      .catch(() => null);
    expect(token).toBeNull();
  });
  it("destroys the app session on local cookie removal before the action continues to Identity logout", async () => {
    const { config, login, runtime } = setup();
    const token = await login();
    await config.events.signOut({ token });
    expect(await runtime.current(token.centralSessionId as string)).toBeNull();
  });
});

describe("#443: central Auth.js adapter with authorization from the runtime", () => {
  function setupAuthz() {
    const c = clock(Date.now());
    vi.spyOn(Date, "now").mockImplementation(c.now);
    const provider = fakeOidc(c);
    const store = createMemoryStore({ clock: c.now });
    const runtime = createSessionRuntime({
      origin: ORIGIN,
      oidc: provider.client,
      store,
      flows: store,
      bounds: { ...BOUNDS, idleMs: null },
      hooks: { refreshAuthorization: async ({ claims }) => ({ roles: rolesClaim(claims) }) },
      deps: { now: c.now, sleep: async () => {} },
    });
    const config = centralAuthConfig({ issuer: ISSUER, clientId: CLIENT_ID, secret: "x".repeat(40) }, () => runtime, {
      exposeAuthorization: (a) => ({ roles: (a as { roles?: string[] } | undefined)?.roles ?? [] }),
    });
    async function login(idTokenRoles: unknown = ["admin"]) {
      return (await config.callbacks.jwt({
        token: {},
        profile: {
          sub: "subject-1",
          iss: ISSUER,
          auth_time: Math.floor(c.now() / 1000),
          iat: Math.floor(c.now() / 1000),
          sid: "central-browser-1",
          roles: idTokenRoles,
        } as never,
        account: { access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 600 },
      }))!;
    }
    return { c, provider, runtime, config, login };
  }

  it("the cookie carries no role snapshot; the session response shows the runtime's CURRENT roles, not the ID token's", async () => {
    const { config, login, provider } = setupAuthz();
    provider.state.roles = ["tester"];
    const token = await login(["admin", "superadmin"]); // what the ID token said at sign-in
    expect(token.roles).toBeUndefined();
    expect(JSON.stringify(token)).not.toMatch(/admin|tester/);
    const session = config.callbacks.session({ session: { user: {} }, token });
    expect(session).toEqual({ user: { id: "subject-1", roles: ["tester"] } });
  });

  it("role removal reaches the session response after revalidateMs, with no new sign-in", async () => {
    const { config, login, provider, c } = setupAuthz();
    provider.state.roles = ["admin"];
    let token = await login();
    expect(config.callbacks.session({ session: { user: {} }, token }).user).toMatchObject({ roles: ["admin"] });
    provider.state.roles = [];
    c.advance(BOUNDS.revalidateMs + 1);
    token = (await config.callbacks.jwt({ token }))!;
    expect(config.callbacks.session({ session: { user: {} }, token }).user).toMatchObject({ roles: [] });
  });

  it("a token object the jwt callback did not just resolve exposes no roles (fail closed, never a snapshot)", async () => {
    const { config, login, provider } = setupAuthz();
    provider.state.roles = ["admin"];
    const token = await login();
    const copy = { ...token, roles: ["admin"] }; // e.g. decoded from the cookie by something else
    expect(config.callbacks.session({ session: { user: {} }, token: copy }).user).toMatchObject({ roles: [] });
  });

  it("the proxy helper reads the same fresh runtime data from the decoded token, ignoring any role field in it", async () => {
    const { runtime, login, provider, c } = setupAuthz();
    provider.state.roles = ["admin"];
    const token = await login();
    const decoded = { ...token, roles: ["superadmin"] }; // a forged or stale role field in the decoded cookie
    const v = await centralSessionView(() => runtime, decoded);
    expect((v?.authz as { roles: string[] }).roles).toEqual(["admin"]);
    provider.state.roles = [];
    c.advance(BOUNDS.revalidateMs + 1);
    expect(((await centralSessionView(() => runtime, decoded))?.authz as { roles: string[] }).roles).toEqual([]);
    // Someone else's session id, a missing id or no token: no view.
    expect(await centralSessionView(() => runtime, { ...decoded, sub: "subject-2" })).toBeNull();
    expect(await centralSessionView(() => runtime, { sub: "subject-1" })).toBeNull();
    expect(await centralSessionView(() => runtime, null)).toBeNull();
    // An outage is thrown for the proxy to deny on, not answered from the decoded cookie.
    provider.state.userinfo = "down";
    c.advance(BOUNDS.revalidateMs + 1);
    await expect(centralSessionView(() => runtime, decoded)).rejects.toBeInstanceOf(IdentityUnavailableError);
  });

  it("without exposeAuthorization the adapter behaves as before (roles from the ID token stay on the token)", async () => {
    const c = clock(Date.now());
    vi.spyOn(Date, "now").mockImplementation(c.now);
    const provider = fakeOidc(c);
    const store = createMemoryStore({ clock: c.now });
    const runtime = createSessionRuntime({
      origin: ORIGIN,
      oidc: provider.client,
      store,
      flows: store,
      bounds: { ...BOUNDS, idleMs: null },
      deps: { now: c.now },
    });
    const config = centralAuthConfig({ issuer: ISSUER, clientId: CLIENT_ID, secret: "x".repeat(40) }, () => runtime);
    const token = (await config.callbacks.jwt({
      token: {},
      profile: {
        sub: "subject-1",
        iss: ISSUER,
        auth_time: Math.floor(c.now() / 1000),
        iat: Math.floor(c.now() / 1000),
        roles: ["admin"],
      } as never,
      account: { access_token: "a", refresh_token: "r", expires_in: 600 },
    }))!;
    expect(token.roles).toEqual(["admin"]);
    expect(config.callbacks.session({ session: { user: {} }, token })).toEqual({ user: { id: "subject-1" } });
  });
});
