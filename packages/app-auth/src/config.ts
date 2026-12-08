/**
 * Configuration of one installation. Everything comes from the consuming app: its origin, its database, its mailer
 * and its secret. Nothing here points at another service.
 */

/** The part of `pg.Pool` (or `pg.Client`) the package uses: one statement at a time. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

/**
 * One code e-mail. `subject` and `text` are ready to send as plain text (`smtpMailer` does). The structured fields carry
 * the same content for an app that renders its own e-mail (its own template and branding, or a mail queue): `code` is
 * the 6-digit code, `kind` what it is for, `locale` the language asked for, `expiresInMinutes` how long it works.
 */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  code: string;
  kind: "signin" | "register";
  locale: Locale;
  expiresInMinutes: number;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/** Structured logs. Never receives an e-mail address, a code, a token or a credential id. */
export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export const LOCALES = ["en", "nl", "fr", "de"] as const;
export type Locale = (typeof LOCALES)[number];

export interface Limits {
  /** Code e-mails per address: at most one per `sendCooldownSeconds`, `sendPerHour` an hour, `sendPerDay` a day. */
  sendCooldownSeconds: number;
  sendPerHour: number;
  sendPerDay: number;
  /** Code e-mails per client IP per 10 minutes (only when the IP is known through a trusted proxy). */
  sendPerIp: number;
  /** All code e-mails of this installation per day. */
  sendGlobalPerDay: number;
  /** Wrong codes before a code is void. */
  codeAttempts: number;
  /** Code checks and passkey sign-ins per client IP per 10 minutes. */
  verifyPerIp: number;
}

export interface AppAuthConfig {
  /** The app's own origin, exactly: `https://testora.cloud`. Also the passkey origin; its host is the passkey RP ID. */
  origin: string;
  /** Shown in e-mails and to the passkey manager. */
  appName: string;
  db: Queryable;
  /** At least 32 characters. Hashes codes and rate-limit keys. Keep it in the app's encrypted env. */
  secret: string;
  mailer: Mailer;
  /** Where the handlers live. Default `/api/auth`. */
  basePath?: string;
  /** Behind a trusted reverse proxy (Caddy): take the client IP from the right-most X-Forwarded-For entry. */
  trustProxy?: boolean;
  /** Default true: anyone may register. */
  allowSignup?: boolean;
  defaultLocale?: Locale;
  session?: {
    /** Default 30. */
    absoluteDays?: number;
    /** Default 7: a session unused this long ends. */
    idleDays?: number;
    /** Default 5: adding or removing a passkey needs a sign-in this recent. */
    freshMinutes?: number;
    /** Default 15: while the database is unreachable, a session checked within this window stays valid; then it ends. */
    storeOutageGraceMinutes?: number;
  };
  /** Cookie name prefix. Default `app-auth`. */
  cookiePrefix?: string;
  limits?: Partial<Limits>;
  /** Default 90: audit rows older than this are deleted by the hourly purge. */
  auditRetentionDays?: number;
  /**
   * Runs work that must finish after the response (the code e-mail). Default: let the promise run on, which suits a
   * long-lived Node server (Next.js standalone). On a serverless host pass the platform's `waitUntil`.
   */
  defer?: (work: Promise<void>) => void;
  log?: Logger;
  /** Tests only. */
  now?: () => number;
}

export interface ResolvedConfig {
  origin: string;
  host: string;
  secure: boolean;
  rpId: string;
  appName: string;
  db: Queryable;
  secret: string;
  mailer: Mailer;
  basePath: string;
  trustProxy: boolean;
  allowSignup: boolean;
  defaultLocale: Locale;
  absoluteMs: number;
  idleMs: number;
  freshMs: number;
  outageGraceMs: number;
  cookies: { session: string; pending: string; challenge: string };
  limits: Limits;
  auditRetentionMs: number;
  defer: (work: Promise<void>) => void;
  log: Logger;
  now: () => number;
}

export class AppAuthConfigError extends Error {
  constructor(message: string) {
    super(`@asafarim/app-auth: ${message}`);
    this.name = "AppAuthConfigError";
  }
}

export const DEFAULT_LIMITS: Limits = {
  sendCooldownSeconds: 60,
  sendPerHour: 5,
  sendPerDay: 20,
  sendPerIp: 20,
  sendGlobalPerDay: 1000,
  codeAttempts: 5,
  verifyPerIp: 50,
};

const silent: Logger = { info() {}, warn() {}, error() {} };

const positive = (value: number | undefined, fallback: number, name: string) => {
  const v = value ?? fallback;
  if (!Number.isFinite(v) || v <= 0) throw new AppAuthConfigError(`${name} must be a positive number`);
  return v;
};

/** Checks everything once, at start-up: a wrong config refuses to start rather than half-working. */
export function resolveConfig(c: AppAuthConfig): ResolvedConfig {
  let url: URL;
  try {
    url = new URL(c.origin);
  } catch {
    throw new AppAuthConfigError("origin must be a URL such as https://testora.cloud");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new AppAuthConfigError("origin must be https (http only for localhost)");
  if (url.origin !== c.origin.replace(/\/$/, ""))
    throw new AppAuthConfigError("origin must be a bare origin, without a path, query or credentials");
  if (!c.appName?.trim()) throw new AppAuthConfigError("appName is required");
  if (typeof c.secret !== "string" || c.secret.length < 32)
    throw new AppAuthConfigError("secret must be at least 32 characters");
  if (!c.db || typeof c.db.query !== "function") throw new AppAuthConfigError("db must be a pg Pool or Client");
  if (!c.mailer || typeof c.mailer.send !== "function") throw new AppAuthConfigError("mailer is required");
  const basePath = (c.basePath ?? "/api/auth").replace(/\/$/, "");
  if (!/^\/[A-Za-z0-9/_-]*$/.test(basePath)) throw new AppAuthConfigError("basePath must be a path such as /api/auth");
  const prefix = c.cookiePrefix ?? "app-auth";
  if (!/^[a-z0-9-]{1,32}$/.test(prefix))
    throw new AppAuthConfigError("cookiePrefix: lowercase letters, digits, dashes");
  const secure = url.protocol === "https:";
  // __Host- needs Secure, no Domain and Path=/; on http://localhost a plain name is used instead.
  const name = (n: string) => (secure ? `__Host-${prefix}.${n}` : `${prefix}.${n}`);
  const limits = { ...DEFAULT_LIMITS, ...c.limits };
  for (const [k, v] of Object.entries(limits)) positive(v, 1, `limits.${k}`);
  const day = 24 * 3600 * 1000;
  return {
    origin: url.origin,
    host: url.host,
    secure,
    rpId: url.hostname,
    appName: c.appName.trim(),
    db: c.db,
    secret: c.secret,
    mailer: c.mailer,
    basePath,
    trustProxy: c.trustProxy ?? false,
    allowSignup: c.allowSignup ?? true,
    defaultLocale: c.defaultLocale ?? "en",
    absoluteMs: positive(c.session?.absoluteDays, 30, "session.absoluteDays") * day,
    idleMs: positive(c.session?.idleDays, 7, "session.idleDays") * day,
    freshMs: positive(c.session?.freshMinutes, 5, "session.freshMinutes") * 60_000,
    outageGraceMs: positive(c.session?.storeOutageGraceMinutes, 15, "session.storeOutageGraceMinutes") * 60_000,
    cookies: { session: name("sid"), pending: name("pending"), challenge: name("challenge") },
    limits,
    auditRetentionMs: positive(c.auditRetentionDays, 90, "auditRetentionDays") * day,
    defer: c.defer ?? ((work) => void work.catch(() => {})),
    log: c.log ?? silent,
    now: c.now ?? Date.now,
  };
}
