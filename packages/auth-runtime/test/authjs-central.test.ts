import { afterEach, describe, expect, it, vi } from "vitest";
import { centralAuth, centralAuthConfig } from "../src/authjs-central.ts";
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
