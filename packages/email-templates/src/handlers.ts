/**
 * `@asafarim/email-templates/handlers`: the admin area's HTTP API, as Fetch-API handlers the app mounts behind its own
 * admin check. The React editor (`@asafarim/email-templates/react`) talks only to these.
 *
 *   // app/api/admin/email-templates/[...path]/route.ts (Next.js)
 *   const handler = createAdminHandler(emails, {
 *     basePath: "/api/admin/email-templates",
 *     origin: "https://app.example.com",
 *     authorize: async (req) => ((await isAdmin(req)) ? { type: "user", id: userId } : null),
 *   });
 *   export const { GET, POST, PUT } = routeHandlers(handler);
 */
import { EMAIL_CATEGORIES, EMAIL_TEXT_FIELDS, type EmailLocaleText, isEmailCategory } from "./catalog.ts";
import {
  EMAIL_IMAGE_LIMITS,
  EMAIL_LOGO_MODES,
  EMAIL_LOGO_SIZE,
  EMAIL_TONES,
  isEmailLogoMode,
  isEmailTone,
} from "./look.ts";
import {
  type EmailActor,
  type EmailTemplates,
  EmailTemplatesError,
  type SaveTemplateInput,
  type TemplateLook,
} from "./server.ts";
import { EMAIL_LIMITS, trimSlashes } from "./validate.ts";

export interface AdminHandlerOptions {
  /** Who is asking, or null to refuse (403). Check the app's own admin role here. */
  authorize(request: Request): Promise<EmailActor | null>;
  /** The app's origin (`https://app.example.com`): a write from any other origin is refused. */
  readonly origin: string;
  /** The path the handler is mounted at (`/api/admin/email-templates`). */
  readonly basePath: string;
}

/** What the editor needs to know about the app's catalogue. */
export interface CatalogInfo {
  readonly locales: readonly string[];
  readonly fallbackLocale: string;
  readonly categories: readonly string[];
  readonly tones: readonly string[];
  readonly logoModes: readonly string[];
  readonly logoSize: typeof EMAIL_LOGO_SIZE;
  readonly limits: typeof EMAIL_LIMITS;
  readonly imageLimits: typeof EMAIL_IMAGE_LIMITS;
  readonly hasDefaultLogo: boolean;
  readonly appName: string;
  readonly variables: Readonly<Record<string, { description?: string; link?: boolean; secret?: boolean }>>;
  readonly system: Readonly<Record<string, { group: string; name: string; when: string }>>;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

export const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => json(status, { error, ...extra });

function sameOrigin(request: Request, origin: string): boolean {
  const o = request.headers.get("origin");
  if (o !== null) return o === new URL(origin).origin;
  // no Origin header (an old browser on a same-origin form): fall back to the fetch metadata
  return request.headers.get("sec-fetch-site") === "same-origin";
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max * 4) : "");

function readTexts(locales: readonly string[], raw: unknown): Record<string, EmailLocaleText> {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, EmailLocaleText> = {};
  for (const l of locales) {
    const t = src[l] && typeof src[l] === "object" ? (src[l] as Record<string, unknown>) : {};
    const fields = {} as Record<(typeof EMAIL_TEXT_FIELDS)[number], string>;
    for (const f of EMAIL_TEXT_FIELDS) fields[f] = str(t[f], EMAIL_LIMITS[f]);
    out[l] = fields;
  }
  return out;
}

function readLook(raw: unknown): TemplateLook | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const l = raw as Record<string, unknown>;
  return {
    tone: isEmailTone(l.tone) ? l.tone : "none",
    logoMode: isEmailLogoMode(l.logoMode) ? l.logoMode : "default",
    logoImageId: typeof l.logoImageId === "string" ? l.logoImageId : null,
    logoSize: typeof l.logoSize === "number" ? l.logoSize : EMAIL_LOGO_SIZE.default,
  };
}

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const v: unknown = await request.json();
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function catalogInfo(emails: EmailTemplates): CatalogInfo {
  const { catalog, brand } = emails;
  return {
    locales: catalog.locales,
    fallbackLocale: catalog.fallbackLocale,
    categories: EMAIL_CATEGORIES,
    tones: EMAIL_TONES,
    logoModes: EMAIL_LOGO_MODES,
    logoSize: EMAIL_LOGO_SIZE,
    limits: EMAIL_LIMITS,
    imageLimits: EMAIL_IMAGE_LIMITS,
    hasDefaultLogo: brand.logo !== undefined,
    appName: brand.name,
    variables: Object.fromEntries(
      Object.entries(catalog.variables).map(([v, s]) => [
        v,
        { description: s.description, link: s.link, secret: s.secret },
      ]),
    ),
    system: Object.fromEntries(
      catalog.systemKeys.map((k) => {
        const s = catalog.system[k]!;
        return [k, { group: s.group, name: s.name, when: s.when }];
      }),
    ),
  };
}

/** One handler for every route under `basePath`. */
export function createAdminHandler(
  emails: EmailTemplates,
  options: AdminHandlerOptions,
): (request: Request) => Promise<Response> {
  const base = trimSlashes(options.basePath);
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(base)) return fail(404, "not_found");
    const parts = url.pathname.slice(base.length).split("/").filter(Boolean);
    const method = request.method.toUpperCase();
    const write = method !== "GET" && method !== "HEAD";
    if (write && !sameOrigin(request, options.origin)) return fail(403, "cross_origin");
    const actor = await options.authorize(request);
    if (!actor) return fail(403, "forbidden");

    try {
      const [a, id, action] = parts;
      if (a === "catalog" && !id && method === "GET") return json(200, catalogInfo(emails));

      if (a === "templates") {
        if (!id && method === "GET") {
          return json(200, await emails.list({ includeArchived: url.searchParams.get("archived") === "1" }));
        }
        if (id && !action && method === "GET") return json(200, await emails.get(id));
        if ((!id && method === "POST") || (id && !action && method === "PUT")) {
          const b = await body(request);
          if (!b) return fail(400, "bad_request");
          const input: SaveTemplateInput = {
            id: id ?? null,
            category: isEmailCategory(b.category) ? b.category : "service",
            name: str(b.name, EMAIL_LIMITS.name),
            enabled: b.enabled !== false,
            texts: readTexts(emails.catalog.locales, b.texts),
            look: readLook(b.look),
            expectedRev: typeof b.expectedRev === "number" ? Math.trunc(b.expectedRev) : -1,
          };
          return json(id ? 200 : 201, await emails.save(input, actor));
        }
        if (id && action === "archive" && method === "POST") {
          await emails.archive(id, actor);
          return json(200, { archived: true });
        }
      }

      if (a === "preview" && !id && method === "POST") {
        const b = await body(request);
        if (!b) return fail(400, "bad_request");
        const rendered = await emails.preview({
          category: isEmailCategory(b.category) ? b.category : "service",
          systemKey: typeof b.systemKey === "string" ? b.systemKey : null,
          texts: readTexts(emails.catalog.locales, b.texts),
          look: readLook(b.look),
          locale: typeof b.locale === "string" ? b.locale : emails.catalog.fallbackLocale,
        });
        return json(200, rendered);
      }

      if (a === "images") {
        if (!id && method === "GET") return json(200, await emails.listImages());
        if (!id && method === "POST") {
          const length = Number(request.headers.get("content-length") ?? "0");
          if (length > EMAIL_IMAGE_LIMITS.bytes + 64 * 1024) return fail(413, "too_large");
          let form: FormData;
          try {
            form = await request.formData();
          } catch {
            return fail(400, "bad_request");
          }
          const file = form.get("file");
          if (!file || typeof file === "string") return fail(400, "bad_request");
          const data = new Uint8Array(await file.arrayBuffer());
          return json(201, await emails.uploadImage({ data, filename: file.name }, actor));
        }
        if (id && !action && method === "GET") {
          const img = await emails.getImage(id);
          if (!img) return fail(404, "not_found");
          return new Response(img.data as Uint8Array<ArrayBuffer>, {
            status: 200,
            headers: {
              "content-type": img.contentType,
              "cache-control": "private, max-age=3600",
              "x-content-type-options": "nosniff",
            },
          });
        }
        if (id && action === "archive" && method === "POST") {
          await emails.archiveImage(id, actor);
          return json(200, { archived: true });
        }
      }
      return fail(404, "not_found");
    } catch (err) {
      if (err instanceof EmailTemplatesError) {
        return fail(err.status, err.code, {
          issues: err.issues,
          ...(err.currentRev === undefined ? {} : { currentRev: err.currentRev }),
        });
      }
      throw err;
    }
  };
}

/** The handler as Next.js route exports: `export const { GET, POST, PUT } = routeHandlers(handler)`. */
export function routeHandlers(handler: (request: Request) => Promise<Response>) {
  return { GET: handler, POST: handler, PUT: handler };
}
