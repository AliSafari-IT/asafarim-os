/**
 * #481: how Knowledge picks its sign-in, what app-auth needs, and how its own grants become permissions (gate()).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../platform.app";
import { appAuthSettings, authMode, permissionsFor } from "../lib/auth-mode";

const ROLES = manifest.roles.map((r) => ({ key: r.key, grants: r.grants }));
const base = {
  KNOWLEDGE_APP_AUTH_SECRET: "s".repeat(32),
  KNOWLEDGE_SMTP_HOST: "qa-os-mailpit",
  KNOWLEDGE_SMTP_FROM: "ASafariM Knowledge QA <no-reply@qa.asafarim.dev>",
};

describe("authMode", () => {
  it("is OIDC unless app-auth is asked for", () => {
    expect(authMode({})).toBe("oidc");
    expect(authMode({ KNOWLEDGE_AUTH_MODE: " " })).toBe("oidc");
    expect(authMode({ KNOWLEDGE_AUTH_MODE: "oidc" })).toBe("oidc");
    expect(authMode({ KNOWLEDGE_AUTH_MODE: "app-auth" })).toBe("app-auth");
  });
  it("refuses anything else", () => {
    expect(() => authMode({ KNOWLEDGE_AUTH_MODE: "appauth" })).toThrow(/must be/);
  });
});

describe("appAuthSettings", () => {
  it("defaults to STARTTLS on 587", () => {
    expect(appAuthSettings(base).smtp).toMatchObject({ host: "qa-os-mailpit", port: 587, security: "starttls" });
  });
  it.each([
    ["a short secret", { KNOWLEDGE_APP_AUTH_SECRET: "short" }],
    ["no SMTP host", { KNOWLEDGE_SMTP_HOST: "" }],
    ["no sender", { KNOWLEDGE_SMTP_FROM: "" }],
    ["a bad security value", { KNOWLEDGE_SMTP_SECURITY: "ssl" }],
    ["a bad port", { KNOWLEDGE_SMTP_PORT: "70000" }],
    ["a user without a password", { KNOWLEDGE_SMTP_USER: "u" }],
  ])("refuses %s", (_, patch) => {
    expect(() => appAuthSettings({ ...base, ...patch })).toThrow();
  });
});

describe("permissionsFor", () => {
  it("maps roles through the manifest, and nothing for unknown roles", () => {
    const author = permissionsFor(["knowledge.author"], ROLES);
    expect(author).toContain("knowledge.content.create");
    expect(author).not.toContain("knowledge.content.publish.any");
    expect(permissionsFor(["knowledge.editor"], ROLES)).toContain("knowledge.content.publish.any");
    expect(permissionsFor(["admin", "identity.admin"], ROLES)).toEqual([]);
  });
});

describe("gate() in app-auth mode", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("../lib/auth");
    vi.doUnmock("../lib/app-auth");
    delete process.env.KNOWLEDGE_AUTH_MODE;
  });

  async function gateWith(subject: string | null, roles: string[]) {
    process.env.KNOWLEDGE_AUTH_MODE = "app-auth";
    vi.doMock("../lib/auth", () => ({
      auth: async () => (subject ? { user: { id: subject }, expires: "" } : null),
    }));
    vi.doMock("../lib/app-auth", () => ({
      ROLE_TABLE: ROLES,
      knowledgeAppAuth: () => ({ grants: { rolesOf: async () => roles } }),
    }));
    return (await import("../lib/gate")).gate;
  }

  it("401 when nobody is signed in", async () => {
    const gate = await gateWith(null, []);
    expect(await gate("knowledge.content.create")).toMatchObject({ ok: false, status: 401 });
  });
  it("403 without a grant that carries the permission; no core-api call", async () => {
    const gate = await gateWith("u1", ["knowledge.learner"]);
    expect(await gate("knowledge.content.create")).toMatchObject({ ok: false, status: 403 });
  });
  it("allows what Knowledge's own grants carry", async () => {
    const gate = await gateWith("u1", ["knowledge.author"]);
    const r = await gate("knowledge.content.create");
    expect(r).toMatchObject({ ok: true, subject: "u1", roles: ["knowledge.author"] });
  });
});
