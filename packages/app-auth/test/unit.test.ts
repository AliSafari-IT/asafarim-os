import { describe, expect, it } from "vitest";

import { AppAuthConfigError, resolveConfig } from "../src/config.ts";
import { hmac, sameHex, sixDigitCode, tokenId } from "../src/crypto.ts";
import { normalizeEmail } from "../src/email.ts";
import { clientIp, readCookie, safeReturnPath, sameOrigin } from "../src/http.ts";

const base = {
  origin: "https://testora.cloud",
  appName: "Testora",
  db: { query: async () => ({ rows: [], rowCount: 0 }) },
  secret: "s".repeat(32),
  mailer: { send: async () => {} },
};

describe("config", () => {
  it("derives the passkey RP ID and __Host- cookies from the origin", () => {
    const c = resolveConfig(base);
    expect(c.rpId).toBe("testora.cloud");
    expect(c.cookies.session).toBe("__Host-app-auth.sid");
    expect(c.outageGraceMs).toBe(15 * 60_000);
  });

  it("uses plain cookie names on http://localhost", () => {
    expect(resolveConfig({ ...base, origin: "http://localhost:3005" }).cookies.session).toBe("app-auth.sid");
  });

  it.each([
    ["http origin", { origin: "http://testora.cloud" }],
    ["origin with a path", { origin: "https://testora.cloud/app" }],
    ["short secret", { secret: "short" }],
    ["no app name", { appName: " " }],
    ["bad base path", { basePath: "api auth" }],
    ["days and minutes for one bound", { session: { idleDays: 1, idleMinutes: 30 } }],
    ["zero minutes", { session: { absoluteMinutes: 0 } }],
    ["an unknown sign-in mode", { signIn: "password" as never }],
    ["passkey-only on a { query } wrapper (no pool to hold a transaction)", { signIn: "passkey" as const }],
  ])("refuses %s", (_, patch) => {
    expect(() => resolveConfig({ ...base, ...patch })).toThrow(AppAuthConfigError);
  });

  it("takes session bounds in minutes, and passkey-only mode (0.5.0)", () => {
    const pool = { ...base.db, connect: async () => ({ ...base.db, release() {} }) };
    const c = resolveConfig({
      ...base,
      db: pool,
      signIn: "passkey",
      session: { absoluteMinutes: 480, idleMinutes: 30 },
    });
    expect([c.absoluteMs, c.idleMs, c.passkeyOnly]).toEqual([480 * 60_000, 30 * 60_000, true]);
    const d = resolveConfig(base);
    expect([d.absoluteMs, d.idleMs, d.passkeyOnly]).toEqual([30 * 86_400_000, 7 * 86_400_000, false]);
  });
});

describe("email", () => {
  it("normalizes case, spaces and Unicode form", () => {
    expect(normalizeEmail("  Ali@Example.COM ")).toBe("ali@example.com");
  });
  it.each(["", "no-at", "a@b", "a b@c.d", "a@@b.c", "x".repeat(250) + "@a.bc", 42])("rejects %s", (v) => {
    expect(normalizeEmail(v)).toBeNull();
  });
});

describe("crypto", () => {
  it("makes six-digit codes", () => {
    for (let i = 0; i < 200; i++) expect(sixDigitCode()).toMatch(/^\d{6}$/);
  });
  it("binds HMACs to their parts unambiguously", () => {
    expect(hmac("k", "ab", "c")).not.toBe(hmac("k", "a", "bc"));
    expect(sameHex(hmac("k", "a"), hmac("k", "a"))).toBe(true);
    expect(sameHex(hmac("k", "a"), hmac("k", "b"))).toBe(false);
    expect(sameHex("", "")).toBe(false);
  });
  it("stores a token only as its hash", () => {
    expect(tokenId("t")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("http", () => {
  const req = (headers: Record<string, string>) =>
    new Request("https://testora.cloud/api/auth/x", { method: "POST", headers });

  it("accepts only the app's own origin", () => {
    expect(sameOrigin(req({ origin: "https://testora.cloud" }), "https://testora.cloud")).toBe(true);
    expect(sameOrigin(req({ origin: "https://evil.example" }), "https://testora.cloud")).toBe(false);
    expect(sameOrigin(req({ origin: "null" }), "https://testora.cloud")).toBe(false);
    expect(sameOrigin(req({ "sec-fetch-site": "same-origin" }), "https://testora.cloud")).toBe(true);
    expect(sameOrigin(req({ "sec-fetch-site": "cross-site" }), "https://testora.cloud")).toBe(false);
    expect(sameOrigin(req({}), "https://testora.cloud")).toBe(false);
  });

  it("takes the client IP only from the trusted proxy's right-most entry", () => {
    const r = req({ "x-forwarded-for": "1.2.3.4, 203.0.113.9" });
    expect(clientIp(r, true)).toBe("203.0.113.9");
    expect(clientIp(r, false)).toBeNull();
    expect(clientIp(req({ "x-forwarded-for": "not-an-ip" }), true)).toBeNull();
  });

  it.each([
    ["/runs?x=1", "/runs?x=1"],
    ["//evil.example/x", "/"],
    ["https://evil.example", "/"],
    ["/\\evil", "/"],
    ["relative", "/"],
    [undefined, "/"],
  ])("return path %s → %s", (raw, expected) => {
    expect(safeReturnPath(raw)).toBe(expected);
  });

  it("reads one cookie", () => {
    expect(readCookie("a=1; __Host-app-auth.sid=tok; b=2", "__Host-app-auth.sid")).toBe("tok");
    expect(readCookie(null, "x")).toBeUndefined();
  });
});
