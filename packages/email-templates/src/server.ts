/**
 * `@asafarim/email-templates/server`: one app's e-mail templates, in the app's own database. The admin area lists,
 * edits and previews them; the app sends its automatic mails by key, with the words the admin saved (or the
 * catalogue's starter words until then).
 *
 *   const emails = createEmailTemplates({ db: pool, catalog, brand, sender });
 *   await emails.send("welcome", { to: user.email, locale: "en", name: user.name });
 *
 * Every write runs in one transaction; `onAudit` gets the same transaction, so the app's audit row commits with it.
 */
import { createHash } from "node:crypto";

import {
  EMAIL_TEXT_FIELDS,
  type EmailCatalog,
  type EmailCategory,
  type EmailLocaleText,
  type EmailTexts,
  completeTexts,
  isEmailCategory,
  linkVariablesOf,
  sampleVariables,
  starterTexts,
} from "./catalog.ts";
import {
  EMAIL_IMAGE_LIMITS,
  EMAIL_LOGO_SIZE,
  type EmailImageType,
  type EmailLogoMode,
  type EmailTone,
  cleanEmailImageName,
  clampEmailLogoSize,
  isEmailLogoMode,
  isCompleteEmailImage,
  isEmailTone,
  sniffEmailImage,
} from "./look.ts";
import { type EmailBrand, type RenderedEmail, renderEmail } from "./render.ts";
import { type PoolLike, type Queryable, inTransaction, qualify } from "./store.ts";
import { type EmailIssue, cleanTexts, validateEmailTemplate } from "./validate.ts";

export type { PoolLike, Queryable } from "./store.ts";

/** Who made a change: stored on the row and passed to `onAudit`. */
export interface EmailActor {
  readonly type: string;
  readonly id: string;
}

/** An image the HTML shows by content id (`<img src="cid:…">`), sent inside the mail. */
export interface InlineImage {
  readonly cid: string;
  readonly filename: string;
  readonly contentType: string;
  /** The bytes, base64. */
  readonly base64: string;
}

export interface OutgoingEmail extends RenderedEmail {
  readonly to: string;
  readonly inlineImages: readonly InlineImage[];
}

/** The app's mail transport (nodemailer, an SMTP client, a queue). */
export interface EmailSender {
  send(mail: OutgoingEmail): Promise<void>;
}

export type EmailAuditEvent =
  | {
      readonly action: "template.save";
      readonly templateId: string;
      /** Field names only, never the words: `name`, `enabled`, `tone`, `logo`, `texts.<locale>`. */
      readonly data: { category: EmailCategory; enabled: boolean; created: boolean; changed: string[]; rev: number };
    }
  | { readonly action: "template.archive"; readonly templateId: string; readonly data: { category: EmailCategory } }
  | {
      readonly action: "image.upload";
      readonly imageId: string;
      readonly data: { contentType: EmailImageType; byteSize: number; width: number; height: number; sha256: string };
    }
  | { readonly action: "image.archive"; readonly imageId: string };

export interface EmailTemplatesConfig<K extends string = string> {
  readonly db: PoolLike;
  readonly catalog: EmailCatalog<K>;
  readonly brand: EmailBrand;
  /** The schema the tables are in, as given to `migrate`. Default: the connection's search path. */
  readonly schema?: string;
  /** Needed by `send`. */
  readonly sender?: EmailSender;
  /** Called inside each write's transaction. Throwing rolls the write back. */
  onAudit?(event: EmailAuditEvent, ctx: { readonly tx: Queryable; readonly actor: EmailActor }): Promise<void> | void;
  /** Whether a template may be archived now (false: something of the app still sends it, `in_use`). */
  canArchive?(templateId: string, tx: Queryable): Promise<boolean>;
  now?(): Date;
}

export type EmailTemplatesErrorCode =
  "not_found" | "invalid" | "stale" | "archived" | "system" | "in_use" | "image_invalid" | "no_sender";

const STATUS: Record<EmailTemplatesErrorCode, number> = {
  not_found: 404,
  invalid: 422,
  stale: 409,
  archived: 409,
  system: 409,
  in_use: 409,
  image_invalid: 422,
  no_sender: 500,
};

export class EmailTemplatesError extends Error {
  readonly status: number;
  constructor(
    readonly code: EmailTemplatesErrorCode,
    readonly issues: readonly EmailIssue[] = [],
    readonly currentRev?: number,
  ) {
    super(`email-templates: ${code}`);
    this.name = "EmailTemplatesError";
    this.status = STATUS[code];
  }
}

export interface TemplateLook {
  readonly tone: EmailTone;
  readonly logoMode: EmailLogoMode;
  readonly logoImageId: string | null;
  readonly logoSize: number;
}

/** A template in the list. */
export interface TemplateSummary {
  readonly id: string;
  readonly systemKey: string | null;
  /** The system mail's group (`account`), for headings; null for other templates. */
  readonly group: string | null;
  readonly category: EmailCategory;
  readonly name: string;
  readonly enabled: boolean;
  readonly archived: boolean;
  /** The subject in the fallback language. */
  readonly subject: string;
  readonly updatedAt: Date;
}

/** A template as the editor opens it. */
export interface TemplateView extends Omit<TemplateSummary, "subject"> {
  readonly texts: Record<string, EmailLocaleText>;
  readonly look: TemplateLook;
  readonly rev: number;
  /** When the app sends it, the values it may hold, and whether it may be switched off; null for other templates. */
  readonly system: {
    readonly when: string;
    readonly variables: readonly string[];
    readonly required: readonly string[];
    readonly canSwitchOff: boolean;
  } | null;
}

export interface SaveTemplateInput {
  /** null: a new template. */
  readonly id: string | null;
  readonly category: EmailCategory;
  readonly name: string;
  readonly enabled: boolean;
  readonly texts: EmailTexts;
  /** Left out: a new template gets the default look, a saved one keeps its own. */
  readonly look?: TemplateLook;
  /** The `rev` the editor opened; 0 for a new template. */
  readonly expectedRev: number;
}

export interface EmailImageSummary {
  readonly id: string;
  readonly filename: string;
  readonly contentType: EmailImageType;
  readonly byteSize: number;
  readonly width: number;
  readonly height: number;
  /** Templates (not archived) that show it. */
  readonly usedBy: number;
  readonly createdAt: Date;
}

export interface EmailImage {
  readonly id: string;
  readonly filename: string;
  readonly contentType: EmailImageType;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface SendInput {
  readonly to: string;
  readonly locale: string;
  readonly name?: string;
  readonly variables?: Readonly<Record<string, string | undefined>>;
}

export type RenderResult =
  | { readonly status: "ready"; readonly mail: RenderedEmail & { readonly inlineImages: readonly InlineImage[] } }
  /** Switched off in the admin area: send nothing. */
  | { readonly status: "off" };

export interface EmailTemplates<K extends string = string> {
  readonly catalog: EmailCatalog<K>;
  readonly brand: EmailBrand;
  /** Adds a row for each system mail of the catalogue that has none yet. Idempotent; the other calls run it once. */
  ensureSystemTemplates(): Promise<void>;
  list(options?: { includeArchived?: boolean }): Promise<TemplateSummary[]>;
  get(id: string): Promise<TemplateView>;
  /** The id of a system mail's template. */
  idOf(key: K): Promise<string>;
  save(input: SaveTemplateInput, actor: EmailActor): Promise<{ id: string; rev: number }>;
  archive(id: string, actor: EmailActor): Promise<void>;
  uploadImage(input: { data: Uint8Array; filename: string }, actor: EmailActor): Promise<EmailImageSummary>;
  listImages(): Promise<EmailImageSummary[]>;
  getImage(id: string): Promise<EmailImage | null>;
  archiveImage(id: string, actor: EmailActor): Promise<void>;
  /** The mail as the editor has it now (not saved), with sample values and the logo as a `data:` URL. */
  preview(input: {
    readonly category: EmailCategory;
    readonly systemKey?: string | null;
    readonly texts: EmailTexts;
    readonly look?: TemplateLook;
    readonly locale: string;
  }): Promise<RenderedEmail>;
  /** A system mail, ready to send (the logo as an inline image). */
  render(key: K, input: Omit<SendInput, "to">): Promise<RenderResult>;
  /** Renders a system mail and hands it to `sender`. `{ sent: false }` when it is switched off. */
  send(key: K, input: SendInput): Promise<{ sent: boolean }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGO_CID = "logo@email-templates";

interface TemplateRow extends Record<string, unknown> {
  id: string;
  system_key: string | null;
  category: string;
  name: string;
  enabled: boolean;
  archived: boolean;
  rev: number;
  tone: string;
  logo_mode: string;
  logo_image_id: string | null;
  logo_size: number;
  updated_at: Date;
}

const lookOf = (r: TemplateRow): TemplateLook => ({
  tone: isEmailTone(r.tone) ? r.tone : "none",
  logoMode: isEmailLogoMode(r.logo_mode) ? r.logo_mode : "default",
  logoImageId: r.logo_image_id,
  logoSize: clampEmailLogoSize(r.logo_size),
});

const toBase64 = (data: Uint8Array): string =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");

export function createEmailTemplates<K extends string>(config: EmailTemplatesConfig<K>): EmailTemplates<K> {
  const { db, catalog, brand } = config;
  const T = {
    images: qualify(config.schema, "email_tpl_images"),
    templates: qualify(config.schema, "email_tpl_templates"),
    texts: qualify(config.schema, "email_tpl_texts"),
  };
  const now = () => config.now?.() ?? new Date();
  let ensured: Promise<void> | null = null;

  async function ensureSystemTemplates(): Promise<void> {
    for (const key of catalog.systemKeys) {
      const spec = catalog.system[key];
      await db.query(
        `INSERT INTO ${T.templates} (system_key, category, name, tone) VALUES ($1, 'system', $2, $3)
         ON CONFLICT (system_key) DO NOTHING`,
        [key, spec.name.slice(0, 120), spec.tone ?? "none"],
      );
    }
  }
  const ensureOnce = () => {
    ensured ??= ensureSystemTemplates().catch((err: unknown) => {
      ensured = null;
      throw err;
    });
    return ensured;
  };

  async function storedTexts(q: Queryable, templateId: string): Promise<Record<string, EmailLocaleText>> {
    const { rows } = await q.query<{
      locale: string;
      subject: string;
      preheader: string;
      heading: string;
      body: string;
      button_text: string;
      button_url: string;
    }>(`SELECT * FROM ${T.texts} WHERE template_id = $1`, [templateId]);
    const out = completeTexts(catalog, undefined);
    for (const r of rows) {
      if (!catalog.locales.includes(r.locale)) continue;
      out[r.locale] = {
        subject: r.subject,
        preheader: r.preheader,
        heading: r.heading,
        body: r.body,
        buttonText: r.button_text,
        buttonUrl: r.button_url,
      };
    }
    return out;
  }

  /** What is sent: the saved words, or a system mail's starter words while nothing was saved. */
  async function textsOf(q: Queryable, row: Pick<TemplateRow, "id" | "system_key">) {
    const stored = await storedTexts(q, row.id);
    if (!row.system_key || !catalog.isSystemKey(row.system_key)) return stored;
    const saved = catalog.locales.some((l) => stored[l]!.subject.trim() !== "" || stored[l]!.body.trim() !== "");
    return saved ? stored : starterTexts(catalog, row.system_key);
  }

  /** Rows of system mails the catalogue no longer has are left alone, and hidden. */
  const known = (r: Pick<TemplateRow, "system_key">) => r.system_key === null || catalog.isSystemKey(r.system_key);

  async function row(q: Queryable, id: string, lock = false): Promise<TemplateRow> {
    if (!UUID.test(id)) throw new EmailTemplatesError("not_found");
    const { rows } = await q.query<TemplateRow>(
      `SELECT * FROM ${T.templates} WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
      [id],
    );
    const r = rows[0];
    if (!r || !known(r)) throw new EmailTemplatesError("not_found");
    return r;
  }

  async function logoFor(q: Queryable, look: TemplateLook) {
    if (look.logoMode === "none") return null;
    if (look.logoMode === "custom" && look.logoImageId) {
      const { rows } = await q.query<{
        filename: string;
        content_type: string;
        width: number;
        height: number;
        data: Buffer;
      }>(`SELECT filename, content_type, width, height, data FROM ${T.images} WHERE id = $1`, [look.logoImageId]);
      const img = rows[0];
      if (img) {
        return {
          filename: img.filename,
          contentType: img.content_type,
          base64: toBase64(img.data),
          natural: { width: img.width, height: img.height },
        };
      }
    }
    const l = brand.logo;
    return l ? { filename: l.filename ?? "logo.png", contentType: l.contentType, base64: l.base64, natural: l } : null;
  }

  const api: EmailTemplates<K> = {
    catalog,
    brand,
    ensureSystemTemplates: async () => {
      await ensureSystemTemplates();
      ensured = Promise.resolve();
    },

    async list(options = {}) {
      await ensureOnce();
      const { rows } = await db.query<TemplateRow & { subject: string | null }>(
        `SELECT t.*, x.subject FROM ${T.templates} t
         LEFT JOIN ${T.texts} x ON x.template_id = t.id AND x.locale = $1
         ${options.includeArchived ? "" : "WHERE NOT t.archived"}
         ORDER BY t.system_key IS NULL, t.category, t.name, t.updated_at DESC`,
        [catalog.fallbackLocale],
      );
      // system mails in the catalogue's order, then the others by category and name
      const order = (r: TemplateRow) =>
        r.system_key === null ? Number.MAX_SAFE_INTEGER : catalog.systemKeys.indexOf(r.system_key as K);
      const sorted = rows.filter(known).sort((a, b) => order(a) - order(b));
      return sorted.map((r) => {
        const key = r.system_key && catalog.isSystemKey(r.system_key) ? r.system_key : null;
        const subject = r.subject ?? "";
        return {
          id: r.id,
          systemKey: key,
          group: key ? catalog.system[key].group : null,
          category: r.category as EmailCategory,
          name: r.name,
          enabled: r.enabled,
          archived: r.archived,
          // a system mail not edited yet shows its starter subject
          subject:
            subject === "" && key ? (starterTexts(catalog, key)[catalog.fallbackLocale]?.subject ?? "") : subject,
          updatedAt: r.updated_at,
        };
      });
    },

    async get(id) {
      await ensureOnce();
      const r = await row(db, id);
      const key = r.system_key && catalog.isSystemKey(r.system_key) ? r.system_key : null;
      const spec = key ? catalog.system[key] : null;
      return {
        id: r.id,
        systemKey: key,
        group: spec?.group ?? null,
        category: r.category as EmailCategory,
        name: r.name,
        enabled: r.enabled,
        archived: r.archived,
        updatedAt: r.updated_at,
        rev: r.rev,
        texts: await textsOf(db, r),
        look: lookOf(r),
        system: spec
          ? {
              when: spec.when,
              variables: ["name", ...spec.variables.filter((v) => v !== "name")],
              required: spec.required ?? [],
              canSwitchOff: spec.canSwitchOff ?? true,
            }
          : null,
      };
    },

    async idOf(key) {
      await ensureOnce();
      const { rows } = await db.query<{ id: string }>(`SELECT id FROM ${T.templates} WHERE system_key = $1`, [key]);
      if (!rows[0]) throw new EmailTemplatesError("not_found");
      return rows[0].id;
    },

    async save(input, actor) {
      await ensureOnce();
      if (!isEmailCategory(input.category)) {
        throw new EmailTemplatesError("invalid", [{ path: "category", code: "not_allowed" }]);
      }
      const texts = cleanTexts(catalog, input.texts);
      const name = input.name.trim();
      return inTransaction(db, async (tx) => {
        const before = input.id ? await row(tx, input.id, true) : null;
        const systemKey = before?.system_key && catalog.isSystemKey(before.system_key) ? before.system_key : null;
        const spec = systemKey ? catalog.system[systemKey] : null;
        const issues = validateEmailTemplate(catalog, { name, texts, systemKey });
        // security mails always go out
        if (spec && spec.canSwitchOff === false && !input.enabled) issues.push({ path: "enabled", code: "required" });
        // a system template stays one; nothing else becomes one
        if ((before ? before.category === "system" : false) !== (input.category === "system")) {
          issues.push({ path: "category", code: "not_allowed" });
        }
        const look = input.look
          ? {
              tone: isEmailTone(input.look.tone) ? input.look.tone : "none",
              logoMode: isEmailLogoMode(input.look.logoMode) ? input.look.logoMode : "default",
              logoSize: clampEmailLogoSize(input.look.logoSize),
              logoImageId: input.look.logoMode === "custom" ? input.look.logoImageId : null,
            }
          : null;
        if (look?.logoMode === "custom") {
          // an uploaded logo still in the list, or the one the template already shows
          const ok =
            look.logoImageId !== null &&
            UUID.test(look.logoImageId) &&
            (
              await tx.query(`SELECT 1 FROM ${T.images} WHERE id = $1 AND (NOT archived OR id = $2)`, [
                look.logoImageId,
                before?.logo_image_id ?? null,
              ])
            ).rows.length > 0;
          if (!ok) issues.push({ path: "logoImageId", code: "required" });
        }
        if (issues.length > 0) throw new EmailTemplatesError("invalid", issues);

        let id: string;
        let rev: number;
        const changed: string[] = [];
        const at = now();
        if (before) {
          if (before.archived) throw new EmailTemplatesError("archived");
          if (before.rev !== input.expectedRev) throw new EmailTemplatesError("stale", [], before.rev);
          const beforeTexts = await textsOf(tx, before);
          const beforeLook = lookOf(before);
          if (before.category !== input.category) changed.push("category");
          if (before.name !== name) changed.push("name");
          if (before.enabled !== input.enabled) changed.push("enabled");
          if (look && beforeLook.tone !== look.tone) changed.push("tone");
          if (
            look &&
            (beforeLook.logoMode !== look.logoMode ||
              beforeLook.logoImageId !== look.logoImageId ||
              beforeLook.logoSize !== look.logoSize)
          ) {
            changed.push("logo");
          }
          for (const l of catalog.locales) {
            if (EMAIL_TEXT_FIELDS.some((f) => beforeTexts[l]?.[f] !== texts[l]?.[f])) changed.push(`texts.${l}`);
          }
          const { rows } = await tx.query<{ rev: number }>(
            `UPDATE ${T.templates} SET name = $2, enabled = $3, category = $11,
               tone = COALESCE($4, tone), logo_mode = COALESCE($5, logo_mode),
               logo_image_id = CASE WHEN $5::text IS NULL THEN logo_image_id ELSE $6::uuid END,
               logo_size = COALESCE($7, logo_size),
               rev = rev + 1, updated_by_type = $8, updated_by_id = $9, updated_at = $10
             WHERE id = $1 RETURNING rev`,
            [
              before.id,
              name,
              input.enabled,
              look?.tone ?? null,
              look?.logoMode ?? null,
              look?.logoImageId ?? null,
              look?.logoSize ?? null,
              actor.type,
              actor.id,
              at,
              input.category,
            ],
          );
          id = before.id;
          rev = rows[0]!.rev;
        } else {
          if (input.expectedRev !== 0) throw new EmailTemplatesError("stale", [], 0);
          const { rows } = await tx.query<{ id: string; rev: number }>(
            `INSERT INTO ${T.templates}
               (category, name, enabled, tone, logo_mode, logo_image_id, logo_size,
                updated_by_type, updated_by_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING id, rev`,
            [
              input.category,
              name,
              input.enabled,
              look?.tone ?? "none",
              look?.logoMode ?? "default",
              look?.logoImageId ?? null,
              look?.logoSize ?? EMAIL_LOGO_SIZE.default,
              actor.type,
              actor.id,
              at,
            ],
          );
          id = rows[0]!.id;
          rev = rows[0]!.rev;
        }
        for (const l of catalog.locales) {
          const t = texts[l]!;
          await tx.query(
            `INSERT INTO ${T.texts} (template_id, locale, subject, preheader, heading, body, button_text, button_url)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (template_id, locale) DO UPDATE SET subject = $3, preheader = $4, heading = $5, body = $6,
               button_text = $7, button_url = $8`,
            [id, l, t.subject, t.preheader, t.heading, t.body, t.buttonText, t.buttonUrl],
          );
        }
        await config.onAudit?.(
          {
            action: "template.save",
            templateId: id,
            data: { category: input.category, enabled: input.enabled, created: before === null, changed, rev },
          },
          { tx, actor },
        );
        return { id, rev };
      });
    },

    async archive(id, actor) {
      await inTransaction(db, async (tx) => {
        const r = await row(tx, id, true);
        if (r.category === "system") throw new EmailTemplatesError("system");
        if (r.archived) return;
        if (config.canArchive && !(await config.canArchive(r.id, tx))) throw new EmailTemplatesError("in_use");
        await tx.query(
          `UPDATE ${T.templates} SET archived = true, rev = rev + 1, updated_by_type = $2, updated_by_id = $3,
             updated_at = $4 WHERE id = $1`,
          [r.id, actor.type, actor.id, now()],
        );
        await config.onAudit?.(
          { action: "template.archive", templateId: r.id, data: { category: r.category as EmailCategory } },
          { tx, actor },
        );
      });
    },

    async uploadImage(input, actor) {
      const size = input.data.byteLength;
      if (size < 1 || size > EMAIL_IMAGE_LIMITS.bytes) {
        throw new EmailTemplatesError("image_invalid", [{ path: "file", code: "too_long" }]);
      }
      const sniffed = sniffEmailImage(input.data);
      if (!sniffed || !isCompleteEmailImage(input.data, sniffed.contentType)) {
        throw new EmailTemplatesError("image_invalid", [{ path: "file", code: "not_allowed" }]);
      }
      const { contentType, width, height } = sniffed;
      const side = (n: number) => n >= EMAIL_IMAGE_LIMITS.minSide && n <= EMAIL_IMAGE_LIMITS.maxSide;
      if (!side(width) || !side(height)) {
        throw new EmailTemplatesError("image_invalid", [{ path: "file", code: "not_allowed" }]);
      }
      const sha256 = createHash("sha256").update(input.data).digest("hex");
      const filename = cleanEmailImageName(input.filename, contentType);
      return inTransaction(db, async (tx) => {
        // the same bytes again: the image already in the list (a unique index settles two uploads at once)
        const inserted = await tx.query<{ id: string; filename: string; created_at: Date }>(
          `INSERT INTO ${T.images}
             (filename, content_type, byte_size, width, height, sha256, data, created_by_type, created_by_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (sha256) WHERE NOT archived DO NOTHING
           RETURNING id, filename, created_at`,
          [
            filename,
            contentType,
            size,
            width,
            height,
            sha256,
            Buffer.from(input.data.buffer, input.data.byteOffset, size),
            actor.type,
            actor.id,
            now(),
          ],
        );
        const found = inserted.rows[0]
          ? undefined
          : (
              await tx.query<{ id: string; filename: string; created_at: Date }>(
                `SELECT id, filename, created_at FROM ${T.images} WHERE sha256 = $1 AND NOT archived`,
                [sha256],
              )
            ).rows[0];
        const saved = inserted.rows[0] ?? found;
        if (!saved) throw new Error("email-templates: image neither inserted nor found");
        if (!found) {
          await config.onAudit?.(
            { action: "image.upload", imageId: saved.id, data: { contentType, byteSize: size, width, height, sha256 } },
            { tx, actor },
          );
        }
        return {
          id: saved.id,
          filename: saved.filename,
          contentType,
          byteSize: size,
          width,
          height,
          usedBy: 0,
          createdAt: saved.created_at,
        };
      });
    },

    async listImages() {
      const { rows } = await db.query<{
        id: string;
        filename: string;
        content_type: EmailImageType;
        byte_size: number;
        width: number;
        height: number;
        used_by: string;
        created_at: Date;
      }>(
        `SELECT i.id, i.filename, i.content_type, i.byte_size, i.width, i.height, i.created_at,
           (SELECT count(*) FROM ${T.templates} t WHERE t.logo_image_id = i.id AND NOT t.archived) AS used_by
         FROM ${T.images} i WHERE NOT i.archived ORDER BY i.created_at DESC`,
      );
      return rows.map((r) => ({
        id: r.id,
        filename: r.filename,
        contentType: r.content_type,
        byteSize: r.byte_size,
        width: r.width,
        height: r.height,
        usedBy: Number(r.used_by),
        createdAt: r.created_at,
      }));
    },

    async getImage(id) {
      if (!UUID.test(id)) return null;
      const { rows } = await db.query<{
        id: string;
        filename: string;
        content_type: EmailImageType;
        width: number;
        height: number;
        data: Buffer;
      }>(`SELECT id, filename, content_type, width, height, data FROM ${T.images} WHERE id = $1`, [id]);
      const r = rows[0];
      return r
        ? {
            id: r.id,
            filename: r.filename,
            contentType: r.content_type,
            width: r.width,
            height: r.height,
            data: r.data,
          }
        : null;
    },

    async archiveImage(id, actor) {
      if (!UUID.test(id)) throw new EmailTemplatesError("not_found");
      await inTransaction(db, async (tx) => {
        // templates that show it keep showing it; it only leaves the list of logos to pick
        const { rowCount } = await tx.query(`UPDATE ${T.images} SET archived = true WHERE id = $1 AND NOT archived`, [
          id,
        ]);
        if (rowCount) await config.onAudit?.({ action: "image.archive", imageId: id }, { tx, actor });
      });
    },

    async preview(input) {
      const look = input.look ?? { tone: "none", logoMode: "default", logoImageId: null, logoSize: 48 };
      const logo = await logoFor(db, look);
      const systemKey = input.systemKey && catalog.isSystemKey(input.systemKey) ? input.systemKey : null;
      return renderEmail({
        catalog,
        brand,
        category: isEmailCategory(input.category) ? input.category : "service",
        locale: input.locale,
        texts: completeTexts(catalog, input.texts),
        name: sampleVariables(catalog).name ?? "",
        variables: sampleVariables(catalog),
        linkVariables: linkVariablesOf(catalog, systemKey),
        look,
        reason: systemKey ? catalog.system[systemKey].reason : undefined,
        ...(logo ? { logoSrc: `data:${logo.contentType};base64,${logo.base64}`, logoNatural: logo.natural } : {}),
      });
    },

    async render(key, input) {
      if (!catalog.isSystemKey(key)) throw new EmailTemplatesError("not_found");
      await ensureOnce();
      const { rows } = await db.query<TemplateRow>(`SELECT * FROM ${T.templates} WHERE system_key = $1`, [key]);
      const r = rows[0];
      if (!r) throw new EmailTemplatesError("not_found");
      const spec = catalog.system[key];
      if (!r.enabled && spec.canSwitchOff !== false) return { status: "off" };
      const look = lookOf(r);
      const logo = await logoFor(db, look);
      const rendered = renderEmail({
        catalog,
        brand,
        category: "system",
        locale: input.locale,
        texts: await textsOf(db, r),
        name: input.name ?? "",
        variables: input.variables ?? {},
        linkVariables: linkVariablesOf(catalog, key),
        look,
        reason: spec.reason,
        ...(logo ? { logoSrc: `cid:${LOGO_CID}`, logoNatural: logo.natural } : {}),
      });
      const inlineImages = logo
        ? [{ cid: LOGO_CID, filename: logo.filename, contentType: logo.contentType, base64: logo.base64 }]
        : [];
      return { status: "ready", mail: { ...rendered, inlineImages } };
    },

    async send(key, input) {
      if (!config.sender) throw new EmailTemplatesError("no_sender");
      const result = await api.render(key, input);
      if (result.status === "off") return { sent: false };
      await config.sender.send({ ...result.mail, to: input.to });
      return { sent: true };
    },
  };
  return api;
}
