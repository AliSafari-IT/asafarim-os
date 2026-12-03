import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import {
  ACCESS_COOKIE_NAME,
  ACCESS_SESSION_PATH,
  signAccessToken,
  verificationKeyOf,
  type SigningKey,
} from "@asafarim/registry-protocol";
import { describe, expect, it } from "vitest";
import {
  createAppSnapshot,
  createGateway,
  methodCovered,
  pathForms,
  routeRegex,
  routeVerdict,
  type GatewayApp,
} from "../src/gateway.ts";

const key: SigningKey = { kid: "t1", privateJwk: generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) };
const NOW = new Date("2026-10-04T12:00:00Z");

const ROUTES = [
  { path: "/api/notes", methods: ["GET" as const], permission: "notes.read" },
  { path: "/api/notes", methods: ["POST" as const], permission: "notes.write" },
  { path: "/api/admin/**", permission: "notes.admin" },
  { path: "/internal/**", expose: false },
];

function gatewayWith(apps: GatewayApp[]) {
  return createGateway({ apps: async () => apps, keys: () => [verificationKeyOf(key)], now: () => NOW });
}
const app = (state: GatewayApp["state"] = "active"): GatewayApp => ({
  id: "notes",
  state,
  manifest: { name: "Notes", routes: ROUTES },
});
const token = (permissions: string[], over: { ttl?: number; audience?: string; now?: Date } = {}) =>
  signAccessToken({
    key,
    subject: "dev-member",
    audience: over.audience ?? "notes",
    roles: [],
    permissions,
    ttlSeconds: over.ttl,
    now: over.now ?? NOW,
  }).token;
const cookie = (t: string) => `${ACCESS_COOKIE_NAME}=${t}; other=1`;

const ask = (
  gw: ReturnType<typeof gatewayWith>,
  over: Partial<{ method: string; uri: string; cookie: string; accept: string; appId: string }>,
) => gw.check({ appId: "notes", method: "GET", uri: "/", ...over });

describe("route globs", () => {
  it("* is one segment, ** any depth, and /x/** also matches /x", () => {
    expect(routeRegex("/api/*").test("/api/notes")).toBe(true);
    expect(routeRegex("/api/*").test("/api/notes/1")).toBe(false);
    expect(routeRegex("/api/**").test("/api/notes/1/2")).toBe(true);
    expect(routeRegex("/api/**").test("/api")).toBe(true);
    expect(routeRegex("/api/**").test("/apix")).toBe(false);
    expect(routeRegex("/a.b").test("/axb")).toBe(false); // a '.' is a dot
  });

  it("every reading of a tricky path is checked: encoded, dot segments, doubled slashes, backslashes", () => {
    expect(pathForms("/internal/%2e%2e/x")).toContain("/x");
    expect(pathForms("//internal//x")).toContain("/internal/x");
    expect(pathForms("/a/./b/../c")).toContain("/a/c");
    expect(pathForms("/%69nternal/x")).toContain("/internal/x");
    expect(pathForms("\\internal\\x")).toContain("/internal/x");
    expect(pathForms("/bad%E0%A4%A")).toEqual(["/bad%E0%A4%A"]); // a malformed escape: only the raw form
    for (const evasive of ["/%69nternal/x", "//internal/x", "/foo/../internal/x", "/internal/%2e/x", "/INTERNAL/x"]) {
      const v = routeVerdict(ROUTES, "GET", evasive);
      // /INTERNAL differs only by case: the app's router is case-sensitive too, so it isn't the hidden path.
      expect(v.hidden, evasive).toBe(evasive !== "/INTERNAL/x");
    }
  });

  it("methods narrow a rule", () => {
    expect(routeVerdict(ROUTES, "GET", "/api/notes").permissions).toEqual(["notes.read"]);
    expect(routeVerdict(ROUTES, "POST", "/api/notes").permissions).toEqual(["notes.write"]);
    expect(routeVerdict(ROUTES, "DELETE", "/api/notes").permissions).toEqual([]);
  });

  it("a route that lists GET also covers HEAD (Next.js runs the GET handler for it)", () => {
    expect(methodCovered(undefined, "HEAD")).toBe(true);
    expect(methodCovered(["GET"], "HEAD")).toBe(true);
    expect(methodCovered(["POST"], "HEAD")).toBe(false);
    expect(methodCovered(["HEAD"], "GET")).toBe(false); // only HEAD follows GET, not the reverse
    expect(methodCovered(["GET"], "OPTIONS")).toBe(false);
    expect(routeVerdict(ROUTES, "HEAD", "/api/notes").permissions).toEqual(["notes.read"]);
    const hiddenGet = [{ path: "/internal/**", methods: ["GET" as const], expose: false }];
    expect(routeVerdict(hiddenGet, "HEAD", "/internal/x").hidden).toBe(true);
    expect(routeVerdict(hiddenGet, "POST", "/internal/x").hidden).toBe(false);
  });
});

describe("the gateway decision", () => {
  it("an inactive, installed-only or uninstalled app: 503, never proxied (page for a browser, JSON otherwise)", async () => {
    for (const state of ["inactive", "installed"] as const) {
      const gw = gatewayWith([app(state)]);
      const page = await ask(gw, { accept: "text/html" });
      expect(page.status).toBe(503);
      expect(page.headers["content-type"]).toMatch(/text\/html/);
      expect(page.body).toContain("Notes is temporarily unavailable");
      const api = await ask(gw, { uri: "/api/notes" });
      expect(api.status).toBe(503);
      expect(JSON.parse(api.body)).toEqual({ error: "app_inactive", state });
    }
    const none = await ask(gatewayWith([]), {});
    expect(none.status).toBe(503);
    expect(JSON.parse(none.body)).toEqual({ error: "app_inactive", state: "not_installed" });
  });

  it("an inactive app is 503 even for a hidden path or with a valid token", async () => {
    const gw = gatewayWith([app("inactive")]);
    expect((await ask(gw, { uri: "/internal/x" })).status).toBe(503);
    expect((await ask(gw, { uri: "/api/notes", cookie: cookie(token(["notes.read"])) })).status).toBe(503);
  });

  it("expose: false paths are 404, even for a holder of every permission", async () => {
    const gw = gatewayWith([app()]);
    const all = cookie(token(["notes.read", "notes.write", "notes.admin"]));
    for (const uri of ["/internal/x", "/internal", "/internal/a/b?x=1", "/%69nternal/x", "//internal/x"]) {
      expect((await ask(gw, { uri, cookie: all })).status, uri).toBe(404);
    }
  });

  it("a path no route marks stays public: 200 with no token", async () => {
    const gw = gatewayWith([app()]);
    for (const uri of ["/", "/api/auth/signin", "/api/health", "/_next/static/x.js"]) {
      expect((await ask(gw, { uri })).status, uri).toBe(200);
    }
    // A method no rule covers is public too (the app re-checks).
    expect((await ask(gw, { method: "DELETE", uri: "/api/notes" })).status).toBe(200);
  });

  it("HEAD on a GET-only route is checked like GET: 401 without a token, 403 without the permission", async () => {
    const gw = gatewayWith([app()]);
    expect((await ask(gw, { method: "HEAD", uri: "/api/notes" })).status).toBe(401);
    const writer = cookie(token(["notes.write"]));
    expect((await ask(gw, { method: "HEAD", uri: "/api/notes", cookie: writer })).status).toBe(403);
    const reader = cookie(token(["notes.read"]));
    expect((await ask(gw, { method: "HEAD", uri: "/api/notes", cookie: reader })).status).toBe(200);
  });

  it("a marked route without a token: 401 JSON naming the refresh path; a browser page is redirected to it", async () => {
    const gw = gatewayWith([app()]);
    const api = await ask(gw, { uri: "/api/notes" });
    expect(api.status).toBe(401);
    expect(JSON.parse(api.body)).toEqual({ error: "unauthenticated", refresh: ACCESS_SESSION_PATH });

    const nav = await ask(gw, { uri: "/api/notes?page=2", accept: "text/html,application/xhtml+xml" });
    expect(nav.status).toBe(302);
    expect(nav.headers.location).toBe(`${ACCESS_SESSION_PATH}?next=${encodeURIComponent("/api/notes?page=2")}`);
  });

  it("an expired token is 401 token_expired; a token for another app or a forged one is invalid_token", async () => {
    const gw = gatewayWith([app()]);
    const old = token(["notes.read"], { now: new Date(NOW.getTime() - 120_000) });
    expect(JSON.parse((await ask(gw, { uri: "/api/notes", cookie: cookie(old) })).body).error).toBe("token_expired");
    const other = token(["notes.read"], { audience: "tasks" });
    expect(JSON.parse((await ask(gw, { uri: "/api/notes", cookie: cookie(other) })).body).error).toBe("invalid_token");
    const forged = `${token(["notes.read"]).slice(0, -4)}AAAA`;
    expect(JSON.parse((await ask(gw, { uri: "/api/notes", cookie: cookie(forged) })).body).error).toBe("invalid_token");
  });

  it("a token is good for exactly its lifetime at the gateway: no skew allowance", async () => {
    const t = cookie(token(["notes.read"]));
    const at = (s: number) =>
      createGateway({
        apps: async () => [app()],
        keys: () => [verificationKeyOf(key)],
        now: () => new Date(NOW.getTime() + s * 1000),
      });
    expect((await ask(at(59), { uri: "/api/notes", cookie: t })).status).toBe(200);
    expect((await ask(at(60), { uri: "/api/notes", cookie: t })).status).toBe(401);
  });

  it("a valid token without the permission: 403 naming it; with it: 200", async () => {
    const gw = gatewayWith([app()]);
    const viewer = cookie(token(["notes.read"]));
    expect((await ask(gw, { uri: "/api/notes", cookie: viewer })).status).toBe(200);
    const denied = await ask(gw, { method: "POST", uri: "/api/notes", cookie: viewer });
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body)).toEqual({ error: "forbidden", permission: "notes.write" });
    const page = await ask(gw, { uri: "/api/admin/users", cookie: viewer, accept: "text/html" });
    expect(page.status).toBe(403);
    expect(page.body).toContain("<code>notes.admin</code>");
    const editor = cookie(token(["notes.read", "notes.write"]));
    expect((await ask(gw, { method: "POST", uri: "/api/notes", cookie: editor })).status).toBe(200);
  });

  it("an evasive path can't dodge a permission rule", async () => {
    const gw = gatewayWith([app()]);
    const viewer = cookie(token(["notes.read"]));
    for (const uri of ["/api/admin/x", "/api//admin/x", "/api/%61dmin/x", "/api/x/../admin/x"]) {
      expect((await ask(gw, { uri, cookie: viewer })).status, uri).toBe(403);
    }
  });

  it("the token is read from its own cookie only, among others", async () => {
    const gw = gatewayWith([app()]);
    const t = token(["notes.read"]);
    expect((await ask(gw, { uri: "/api/notes", cookie: `a=b; ${ACCESS_COOKIE_NAME}=${t}; c=d` })).status).toBe(200);
    expect((await ask(gw, { uri: "/api/notes", cookie: `session=${t}` })).status).toBe(401);
  });

  it("without a signing key every marked route is refused (fail closed)", async () => {
    const gw = createGateway({ apps: async () => [app()], keys: () => [], now: () => NOW });
    expect((await ask(gw, { uri: "/api/notes", cookie: cookie(token(["notes.read"])) })).status).toBe(401);
  });

  it("escapes the permission and app name in the pages", async () => {
    const gw = gatewayWith([{ id: "notes", state: "inactive", manifest: { name: "<b>x</b>", routes: [] } }]);
    expect((await ask(gw, { accept: "text/html" })).body).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});

describe("the app snapshot", () => {
  it("serves one load for a while, reloads after the TTL, and on invalidate", async () => {
    let loads = 0;
    let t = 0;
    const snap = createAppSnapshot(async () => (loads++, []), { ttlMs: 2000, now: () => t });
    await snap.apps();
    await snap.apps();
    expect(loads).toBe(1);
    t = 1999;
    await snap.apps();
    expect(loads).toBe(1);
    t = 2000;
    await snap.apps();
    expect(loads).toBe(2);
    snap.invalidate();
    await snap.apps();
    expect(loads).toBe(3);
  });

  it("never serves a failed load again", async () => {
    let n = 0;
    const snap = createAppSnapshot(async () => {
      if (n++ === 0) throw new Error("db down");
      return [];
    });
    await expect(snap.apps()).rejects.toThrow("db down");
    await expect(snap.apps()).resolves.toEqual([]);
  });
});

// P2b (AUTH-P2-R01 § 3): Knowledge's back-channel logout route, read against Knowledge's REAL manifest (as data: the
// core imports no app). No route rule covers it, so an active Knowledge gets the signed provider POST with no cookie,
// and nothing else changes: the studio stays protected, an inactive Knowledge answers 503.
describe("Knowledge's back-channel logout route at the dev gateway", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../../apps/knowledge/platform.app.json", import.meta.url), "utf8"),
  ) as { name: string; routes: GatewayApp["manifest"]["routes"] };
  const knowledge = (state: GatewayApp["state"] = "active"): GatewayApp => ({
    id: "knowledge",
    state,
    manifest: { name: manifest.name, routes: manifest.routes },
  });
  const askK = (gw: ReturnType<typeof gatewayWith>, over: Partial<{ method: string; uri: string; accept: string }>) =>
    gw.check({ appId: "knowledge", method: "POST", uri: "/api/auth/backchannel-logout", ...over });

  it("reaches an active Knowledge without a cookie or token, for POST and for the 405 methods", async () => {
    const gw = gatewayWith([knowledge()]);
    for (const method of ["POST", "GET", "PUT", "DELETE"])
      expect((await askK(gw, { method })).status, method).toBe(200);
  });

  it("an inactive Knowledge answers 503 for it (never proxied)", async () => {
    expect((await askK(gatewayWith([knowledge("inactive")]), {})).status).toBe(503);
  });

  it("the studio stays protected (401 without a token; a browser page is redirected)", async () => {
    const gw = gatewayWith([knowledge()]);
    expect((await askK(gw, { method: "GET", uri: "/studio" })).status).toBe(401);
    const page = await askK(gw, { method: "GET", uri: "/studio/content/x", accept: "text/html" });
    expect(page.status).toBe(302);
  });
});
