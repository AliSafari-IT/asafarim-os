/**
 * P2b (AUTH-P2-R01 § 3): asafarimCentralAuth gives the Auth.js config and the back-channel handler ONE lazily created
 * runtime (same store, prefix, client id and bounds); asafarimCentralAuthConfig keeps its contract for the apps that
 * have no back-channel route (Docs, Admin, Flow, Notes). The runtime's parts are replaced by recorders here; the real
 * runtime, store and provider path is test 4d in core/identity/test/auth-runtime.integration.test.ts.
 */
import type * as AuthjsCentral from "@asafarim/auth-runtime/authjs-central";
import { beforeEach, describe, expect, it, vi } from "vitest";

const made = vi.hoisted(() => ({
  runtimes: [] as { backchannelLogout: ReturnType<typeof vi.fn>; opts: Record<string, unknown> }[],
  stores: [] as Record<string, unknown>[],
  configGetters: [] as (() => unknown)[],
  handlerGetters: [] as (() => unknown)[],
}));

vi.mock("ioredis", () => ({
  Redis: class {
    on() {}
  },
}));
vi.mock("@asafarim/auth-runtime/stores/redis", () => ({
  createRedisStore: (o: Record<string, unknown>) => (made.stores.push(o), { kind: "store" }),
}));
vi.mock("@asafarim/auth-runtime/oidc", () => ({ createOidcClient: (o: unknown) => ({ kind: "oidc", o }) }));
vi.mock("@asafarim/auth-runtime/session", () => ({
  createSessionRuntime: (opts: Record<string, unknown>) => {
    const r = { backchannelLogout: vi.fn(async () => {}), opts };
    made.runtimes.push(r);
    return r;
  },
}));
vi.mock("@asafarim/auth-runtime/authjs-central", async (orig) => {
  const real = await orig<typeof AuthjsCentral>();
  return {
    ...real,
    centralAuthConfig: (_o: unknown, getter: () => unknown) => (made.configGetters.push(getter), { kind: "config" }),
    centralBackchannelLogoutHandler: (getter: () => unknown) => {
      made.handlerGetters.push(getter);
      return real.centralBackchannelLogoutHandler(getter as never);
    },
  };
});

const { asafarimCentralAuth, asafarimCentralAuthConfig } = await import("../src/central-auth.ts");
const OPTS = {
  origin: "https://learn.example",
  issuer: "https://id.example",
  clientId: "knowledge",
  secret: "s".repeat(40),
};
const post = (body: string) =>
  new Request("https://learn.example/api/auth/backchannel-logout", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });

beforeEach(() => {
  made.runtimes.length = made.stores.length = made.configGetters.length = made.handlerGetters.length = 0;
  process.env.AUTH_SESSION_REDIS_URL = "redis://localhost:6379/9";
});

describe("asafarimCentralAuth: one runtime for sign-in and back-channel logout", () => {
  it("the config and the handler share one lazy runtime: created once, on first use, whichever side asks first", async () => {
    const central = asafarimCentralAuth(OPTS);
    expect(made.runtimes).toHaveLength(0); // lazy: nothing connects at import time
    const res = await central.backchannelLogout(post("logout_token=t1"));
    expect(res.status).toBe(200);
    expect(made.runtimes).toHaveLength(1);
    expect(made.configGetters).toHaveLength(1);
    expect(made.handlerGetters).toHaveLength(1);
    // The getter the Auth.js config holds returns the very runtime the handler used.
    expect(made.configGetters[0]!()).toBe(made.runtimes[0]);
    expect(made.handlerGetters[0]!()).toBe(made.runtimes[0]);
    await central.backchannelLogout(post("logout_token=t2"));
    expect(made.runtimes).toHaveLength(1);
    expect(made.runtimes[0]!.backchannelLogout.mock.calls).toEqual([["t1"], ["t2"]]);
  });

  it("the shared runtime has the app's store prefix and its bounds (revalidateMs stays 1)", async () => {
    const central = asafarimCentralAuth(OPTS);
    await central.backchannelLogout(post("logout_token=t"));
    expect(made.stores[0]).toMatchObject({ prefix: "central-auth:knowledge" });
    expect(made.runtimes[0]!.opts).toMatchObject({
      origin: "https://learn.example",
      bounds: { absoluteMs: 43_200_000, idleMs: null, freshMs: 300_000, revalidateMs: 1 },
    });
  });

  it("two apps' instances never share a runtime or a prefix", async () => {
    const a = asafarimCentralAuth(OPTS);
    const b = asafarimCentralAuth({ ...OPTS, clientId: "docs", origin: "https://docs.example" });
    await a.backchannelLogout(post("logout_token=t"));
    await b.backchannelLogout(post("logout_token=t"));
    expect(made.runtimes).toHaveLength(2);
    expect(made.stores.map((s) => s.prefix)).toEqual(["central-auth:knowledge", "central-auth:docs"]);
  });

  it("without session storage configured, the handler answers 503 (never 200) and the config still builds", async () => {
    delete process.env.AUTH_SESSION_REDIS_URL;
    const central = asafarimCentralAuth(OPTS);
    expect(central.config).toEqual({ kind: "config" });
    expect((await central.backchannelLogout(post("logout_token=t"))).status).toBe(503);
    expect(made.runtimes).toHaveLength(0);
  });
});

describe("asafarimCentralAuthConfig keeps its contract (Docs, Admin, Flow, Notes)", () => {
  it("returns the Auth.js config itself, built over the same lazy runtime getter", () => {
    const config = asafarimCentralAuthConfig(OPTS);
    expect(config).toEqual({ kind: "config" });
    expect(made.configGetters).toHaveLength(1);
    expect(made.runtimes).toHaveLength(0);
    expect(made.configGetters[0]!()).toBe(made.runtimes[0]);
    expect(made.runtimes).toHaveLength(1);
  });
});
