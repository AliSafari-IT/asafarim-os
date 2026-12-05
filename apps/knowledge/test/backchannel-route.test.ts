/**
 * P2b (AUTH-P2-R01 § 3): Knowledge's back-channel logout route is the shared handler from lib/auth.ts (one runtime with
 * the app's sessions), and keeps the HTTP contract when mounted as a Next.js route. Token validation against the real
 * provider is core/identity's test 4d; this file is about the wiring.
 */
import type * as CentralAuth from "@asafarim/app-sdk/central-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// next-auth's own ESM build does not load under vitest (it imports "next/server" without an extension). The route does
// not go through NextAuth; the stub records the config lib/auth hands it, which must be the same central instance's.
const nextAuthConfigs: unknown[] = [];
// The real app-sdk factory, recorded: core/identity's test 4d drives the handler this factory returns against the real
// provider; here we pin that Knowledge's route IS that handler, built with Knowledge's own options.
const built: { opts: object; result: { config: unknown; backchannelLogout: unknown } }[] = [];
vi.mock("@asafarim/app-sdk/central-auth", async (importOriginal) => {
  const real = await importOriginal<typeof CentralAuth>();
  return {
    ...real,
    asafarimCentralAuth: (opts: Parameters<typeof real.asafarimCentralAuth>[0]) => {
      const result = real.asafarimCentralAuth(opts);
      built.push({ opts, result });
      return result;
    },
  };
});
vi.mock("next-auth", () => ({
  default: (config: unknown) => (
    nextAuthConfigs.push(config),
    { handlers: {}, auth: async () => null, signIn: vi.fn(), signOut: vi.fn() }
  ),
}));

// lib/auth reads these when it is first imported (below, inside the tests): pin the defaults Knowledge ships with.
delete process.env.ASAFARIM_APP_ID;
delete process.env.KNOWLEDGE_PUBLIC_ORIGIN;
delete process.env.KNOWLEDGE_DEV_SIGNIN_ORIGINS;

const URL_ = "http://knowledge.localhost/api/auth/backchannel-logout";
const form = (body: string) =>
  new Request(URL_, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });

describe("Knowledge back-channel logout route", () => {
  const saved = process.env.AUTH_SESSION_REDIS_URL;
  beforeEach(() => {
    delete process.env.AUTH_SESSION_REDIS_URL;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AUTH_SESSION_REDIS_URL;
    else process.env.AUTH_SESSION_REDIS_URL = saved;
  });

  it("every exported method is lib/auth's back-channel handler", async () => {
    const route = await import("../app/api/auth/backchannel-logout/route");
    const { backchannelLogout, oidc } = await import("../lib/auth");
    expect(typeof backchannelLogout).toBe("function");
    // The OIDC runtime is built on first use (#481: an app-auth deploy never builds it).
    const runtime = oidc();
    for (const m of ["POST", "GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"] as const)
      expect(route[m], m).toBe(backchannelLogout);
    // ONE central instance: NextAuth got its config, the route got its handler; Knowledge's client and origin.
    expect(built).toHaveLength(1);
    expect(built[0]!.opts).toMatchObject({ clientId: "knowledge", origin: "https://learn.asafarim.site" });
    // NextAuth got that instance's config, extended only by Knowledge's sign-in and error pages and redirect check (P2c).
    const central = built[0]!.result.config as Record<string, unknown> & { callbacks: Record<string, unknown> };
    expect(nextAuthConfigs).toHaveLength(1);
    const given = nextAuthConfigs[0] as Record<string, unknown> & { callbacks: Record<string, unknown> };
    for (const k of Object.keys(central)) if (k !== "callbacks") expect(given[k], k).toBe(central[k]);
    for (const k of Object.keys(central.callbacks)) expect(given.callbacks[k], k).toBe(central.callbacks[k]);
    expect(given.pages).toEqual({ signIn: "/auth/sign-in", error: "/auth/denied" });
    // The redirect check is bound to Knowledge's public origin (the only trusted one here), not to another base.
    const redirect = given.callbacks.redirect as (p: { url: string; baseUrl: string }) => string;
    expect(redirect({ url: "/studio", baseUrl: "https://evil.example" })).toBe("https://learn.asafarim.site/studio");
    expect(redirect({ url: "https://learn.asafarim.site/studio", baseUrl: "https://evil.example" })).toBe(
      "https://learn.asafarim.site/studio",
    );
    // The route's handler delegates to that one instance's back-channel handler.
    expect(runtime.central.backchannelLogout).toBe(built[0]!.result.backchannelLogout);
  });

  it("405 with Allow: POST for other methods; 400 without one token; 413 over 16 KiB; all no-store, no reason", async () => {
    const { POST, GET, DELETE } = await import("../app/api/auth/backchannel-logout/route");
    const cases: [Promise<Response>, number][] = [
      [GET(new Request(URL_)), 405],
      [DELETE(new Request(URL_, { method: "DELETE" })), 405],
      [POST(form("")), 400],
      [POST(form("logout_token=a&logout_token=b")), 400],
      [POST(form(`logout_token=${"a".repeat(17 * 1024)}`)), 413],
    ];
    for (const [pending, status] of cases) {
      const res = await pending;
      expect(res.status).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
      // The 405 keeps the Node adapter's fixed text; every other refusal has an empty body. No reason either way.
      if (status === 405) expect(res.headers.get("allow")).toBe("POST");
      expect(await res.text()).toBe(status === 405 ? "Method not allowed." : "");
    }
  });

  it("without session storage configured a token is a retryable 503, never a 200", async () => {
    const { POST } = await import("../app/api/auth/backchannel-logout/route");
    const res = await POST(form("logout_token=a.b.c"));
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("");
  });
});
