/**
 * The server and the admin handlers against a real PostgreSQL (EMAIL_TEMPLATES_TEST_DATABASE_URL, an admin URL: each
 * run creates and drops its own database). Skipped without it.
 */
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { completeTexts } from "../src/catalog.ts";
import { createAdminHandler } from "../src/handlers.ts";
import { migrate } from "../src/migrations.ts";
import {
  type EmailAuditEvent,
  type EmailTemplates,
  EmailTemplatesError,
  type OutgoingEmail,
  createEmailTemplates,
} from "../src/server.ts";
import { brand, catalog, png } from "./fixtures.ts";

const ADMIN = process.env.EMAIL_TEMPLATES_TEST_DATABASE_URL;
const actor = { type: "user", id: "u-1" };
const ORIGIN = "https://app.example.com";

describe.skipIf(!ADMIN)("email templates (PostgreSQL)", () => {
  const dbName = `email_tpl_test_${process.pid}_${Date.now()}`;
  let admin: pg.Client;
  let pool: pg.Pool;
  let emails: EmailTemplates<(typeof catalog.systemKeys)[number]>;
  let sent: OutgoingEmail[];
  let audit: EmailAuditEvent[];
  let inUse: boolean;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    expect(await migrate(pool, { schema: "mail" })).toEqual([1]);
    expect(await migrate(pool, { schema: "mail" })).toEqual([]);
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE mail.email_tpl_texts, mail.email_tpl_templates, mail.email_tpl_images CASCADE");
    sent = [];
    audit = [];
    inUse = false;
    emails = createEmailTemplates({
      db: pool,
      catalog,
      brand,
      schema: "mail",
      sender: { send: async (m) => void sent.push(m) },
      onAudit: (e) => void audit.push(e),
      canArchive: async () => !inUse,
    });
  });

  const newTemplate = (patch: Record<string, unknown> = {}) =>
    emails.save(
      {
        id: null,
        category: "service",
        name: "Opening hours",
        enabled: true,
        texts: completeTexts(catalog, { en: { subject: "We're open", body: "From 9 to 5." } }),
        expectedRev: 0,
        ...patch,
      },
      actor,
    );

  it("lists every system mail with its starter subject, then the ones written here", async () => {
    await newTemplate();
    const list = await emails.list();
    expect(list.map((t) => t.systemKey)).toEqual(["welcome", "verify_email", "sign_in_code", null]);
    expect(list.find((t) => t.systemKey === "welcome")).toMatchObject({
      subject: "Welcome, {{name}}",
      group: "account",
    });
    expect(list.at(-1)).toMatchObject({ name: "Opening hours", subject: "We're open", category: "service" });
  });

  it("sends a system mail with its starter words until it is edited, then with the saved ones", async () => {
    expect(await emails.send("welcome", { to: "a@example.com", locale: "nl", name: "Sam" })).toEqual({ sent: true });
    expect(sent[0]).toMatchObject({ to: "a@example.com", subject: "Welkom, Sam" });
    expect(sent[0]!.html).toContain('src="cid:logo@email-templates"');
    expect(sent[0]!.inlineImages).toHaveLength(1);

    const id = await emails.idOf("welcome");
    const view = await emails.get(id);
    expect(view.system).toMatchObject({ canSwitchOff: true, variables: ["name"] });
    await emails.save(
      {
        id,
        category: "system",
        name: view.name,
        enabled: true,
        texts: { ...view.texts, en: { ...view.texts.en!, subject: "Hello {{name}}, welcome aboard" } },
        expectedRev: view.rev,
      },
      actor,
    );
    await emails.send("welcome", { to: "a@example.com", locale: "en", name: "Sam" });
    expect(sent[1]!.subject).toBe("Hello Sam, welcome aboard");
    expect(audit.at(-1)).toMatchObject({ action: "template.save", data: { created: false, changed: ["texts.en"] } });
  });

  it("sends nothing for a system mail switched off; a security mail can't be switched off", async () => {
    const welcome = await emails.get(await emails.idOf("welcome"));
    await emails.save({ ...welcome, enabled: false, expectedRev: welcome.rev }, actor);
    expect(await emails.send("welcome", { to: "a@example.com", locale: "en" })).toEqual({ sent: false });
    expect(sent).toHaveLength(0);

    const verify = await emails.get(await emails.idOf("verify_email"));
    await expect(emails.save({ ...verify, enabled: false, expectedRev: verify.rev }, actor)).rejects.toMatchObject({
      code: "invalid",
      issues: [{ path: "enabled", code: "required" }],
    });
  });

  it("refuses a save on an older version, and keeps category rules", async () => {
    const { id, rev } = await newTemplate();
    const view = await emails.get(id);
    await emails.save({ ...view, name: "First", expectedRev: rev }, actor);
    await expect(emails.save({ ...view, name: "Second", expectedRev: rev }, actor)).rejects.toMatchObject({
      code: "stale",
      status: 409,
      currentRev: rev + 1,
    });
    await expect(newTemplate({ category: "system" })).rejects.toMatchObject({ code: "invalid" });
    const welcome = await emails.get(await emails.idOf("welcome"));
    await expect(
      emails.save({ ...welcome, category: "service", expectedRev: welcome.rev }, actor),
    ).rejects.toMatchObject({
      code: "invalid",
    });
  });

  it("saves a change of category between written ones", async () => {
    const { id, rev } = await newTemplate();
    await emails.save({ ...(await emails.get(id)), category: "newsletter", expectedRev: rev }, actor);
    expect((await emails.get(id)).category).toBe("newsletter");
  });

  it("keeps one image for the same bytes uploaded at once, and refuses a cut-off file", async () => {
    const bytes = png(40, 40);
    const [a, b] = await Promise.all([
      emails.uploadImage({ data: bytes, filename: "a.png" }, actor),
      emails.uploadImage({ data: bytes, filename: "b.png" }, actor),
    ]);
    expect(a.id).toBe(b.id);
    await expect(emails.uploadImage({ data: bytes.slice(0, 24), filename: "c.png" }, actor)).rejects.toMatchObject({
      code: "image_invalid",
    });
  });

  it("archives a written template unless it is in use; never a system one", async () => {
    const { id } = await newTemplate();
    inUse = true;
    await expect(emails.archive(id, actor)).rejects.toMatchObject({ code: "in_use" });
    inUse = false;
    await emails.archive(id, actor);
    expect((await emails.list()).some((t) => t.id === id)).toBe(false);
    expect((await emails.list({ includeArchived: true })).find((t) => t.id === id)?.archived).toBe(true);
    await expect(emails.archive(await emails.idOf("welcome"), actor)).rejects.toBeInstanceOf(EmailTemplatesError);
  });

  it("uploads a logo once per content, uses it in a mail, and refuses what isn't an image", async () => {
    const a = await emails.uploadImage({ data: png(64, 32), filename: "../../logo <x>.png" }, actor);
    const b = await emails.uploadImage({ data: png(64, 32), filename: "again.png" }, actor);
    expect(b.id).toBe(a.id);
    expect(a.filename).toBe("logo x.png");
    await expect(
      emails.uploadImage({ data: new TextEncoder().encode("<svg/>"), filename: "x.svg" }, actor),
    ).rejects.toMatchObject({ code: "image_invalid" });

    const welcome = await emails.get(await emails.idOf("welcome"));
    await emails.save(
      {
        ...welcome,
        look: { tone: "info", logoMode: "custom", logoImageId: a.id, logoSize: 48 },
        expectedRev: welcome.rev,
      },
      actor,
    );
    expect((await emails.listImages())[0]).toMatchObject({ id: a.id, usedBy: 1 });
    const r = await emails.render("welcome", { locale: "en" });
    expect(r.status === "ready" && r.mail.inlineImages[0]?.filename).toBe("logo x.png");
    expect(r.status === "ready" && r.mail.html).toContain('width="96" height="48"');

    await expect(
      emails.save(
        {
          ...welcome,
          look: { tone: "info", logoMode: "custom", logoImageId: crypto.randomUUID(), logoSize: 48 },
          expectedRev: welcome.rev + 1,
        },
        actor,
      ),
    ).rejects.toMatchObject({ issues: [{ path: "logoImageId", code: "required" }] });
  });

  describe("admin handler", () => {
    const handler = () =>
      createAdminHandler(emails, {
        basePath: "/api/admin/email-templates",
        origin: ORIGIN,
        authorize: async (req) => (req.headers.get("x-admin") === "1" ? actor : null),
      });
    const call = (path: string, init: RequestInit & { admin?: boolean } = {}) =>
      handler()(
        new Request(`${ORIGIN}/api/admin/email-templates${path}`, {
          ...init,
          headers: { ...(init.admin === false ? {} : { "x-admin": "1" }), origin: ORIGIN, ...(init.headers ?? {}) },
        }),
      );

    it("refuses someone the app doesn't authorize, and a write from another origin", async () => {
      expect((await call("/templates", { admin: false })).status).toBe(403);
      const res = await call("/templates", { method: "POST", body: "{}", headers: { origin: "https://evil.example" } });
      expect(res.status).toBe(403);
    });

    it("lists, creates, previews and reports issues", async () => {
      const cat = await (await call("/catalog")).json();
      expect(cat).toMatchObject({ locales: ["en", "nl"], fallbackLocale: "en", hasDefaultLogo: true });

      const bad = await call("/templates", {
        method: "POST",
        body: JSON.stringify({ name: "", texts: {}, expectedRev: 0 }),
      });
      expect(bad.status).toBe(422);
      expect((await bad.json()).issues).toContainEqual({ path: "name", code: "required" });

      const ok = await call("/templates", {
        method: "POST",
        body: JSON.stringify({
          name: "News",
          category: "newsletter",
          texts: { en: { subject: "News", body: "Hi" } },
          expectedRev: 0,
        }),
      });
      expect(ok.status).toBe(201);
      const { id } = await ok.json();
      expect((await (await call(`/templates/${id}`)).json()).category).toBe("newsletter");

      const preview = await call("/preview", {
        method: "POST",
        body: JSON.stringify({
          category: "system",
          systemKey: "verify_email",
          locale: "nl",
          texts: { en: { subject: "Confirm", body: "Go", buttonText: "Go", buttonUrl: "{{link}}" } },
        }),
      });
      const rendered = await preview.json();
      expect(rendered.html).toContain('href="https://example.com/"');
      expect(rendered.html).toContain("data:image/png;base64,");
      expect((await call("/templates/not-a-uuid")).status).toBe(404);
    });
  });
});
