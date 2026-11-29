/**
 * Environment for the identity service. Every secret comes from env (the
 * deployment's encrypted env file); nothing secret is read from disk except the
 * client config, which names env vars for client secrets instead of holding them.
 */
import { readFileSync } from "node:fs";
import type { SmtpConfig, SmtpSecurity } from "@asafarim/smtp";
import { importJWK, type CryptoKey, type JWK, type KeyObject } from "jose";
import {
  admissionPolicies,
  appLinks,
  headlessClients,
  loadClients,
  type AppLink,
  type ClientConfigFile,
  type HeadlessClient,
  type OidcClient,
} from "./clients.ts";
import { normalizeEmail } from "./email.ts";
import type { GoogleConfig } from "./google.ts";
import type { AdmissionPolicy } from "./admission.ts";
import { isE164, normalizePhone, parsePrefixes } from "./phone.ts";
import type { TwilioConfig } from "./sms.ts";
import type { Identity } from "./store.ts";

/** IDENTITY_LOGIN_METHOD=hub (the default): login delegated to Hub (ADR 0002, Addendum A). */
export interface HubLoginConfig {
  method: "hub";
  accountsDatabaseUrl: string;
  handoffPrivateKey: CryptoKey | KeyObject;
  hubPublicKey: CryptoKey | KeyObject;
  hubContinueUrl: string;
}

/** IDENTITY_LOGIN_METHOD=local: the service's own sign-in (email codes, passkeys, SMS), connections in its own database. */
export interface LocalLoginConfig {
  method: "local";
  databaseUrl: string;
  otpSecret: string;
  homeUrl: string;
  /** The Admin console (IDENTITY_ADMIN_CONSOLE_URL), linked in an identity admin's header. Optional. */
  adminConsoleUrl?: string;
  /** The OIDC clients whose ID tokens may read the sign-in trail (IDENTITY_AUDIT_READERS, default core-admin). */
  auditReaders: string[];
  /** The first admin's identities, connected only while no admin is. Empty when unset. */
  bootstrapAdmin: Identity[];
  passkeys: boolean;
  /** "Continue with Google", when on (IDENTITY_GOOGLE_CLIENT_ID / _SECRET). */
  google: GoogleConfig | null;
  email: {
    mailer: { kind: "smtp"; smtp: Omit<SmtpConfig, "heloName"> & { from: string } } | { kind: "dev-log" };
    dailyLimit: number;
  } | null;
  sms: {
    sender: { provider: "twilio"; twilio: TwilioConfig } | { provider: "dev-log" };
    allowedPrefixes: string[];
    dailyLimit: number;
  } | null;
}

export interface IdentityConfig {
  issuer: string;
  port: number;
  redisUrl: string;
  /** Private OIDC signing keys (EC P-256, ES256). The first one signs; the rest stay in JWKS for rotation. */
  jwks: { keys: JWK[] };
  cookieKeys: string[];
  clients: OidcClient[];
  /** The named clients, offered on the account page. */
  apps: AppLink[];
  /** Each client's admission policy (default `restricted`), from the server-side clients file only. */
  admission: Map<string, AdmissionPolicy>;
  /** The clients that may use the headless API (headless.ts), by id. */
  headless: Map<string, HeadlessClient>;
  trustProxy: boolean;
  login: HubLoginConfig | LocalLoginConfig;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new ConfigError(`${name} is not set`);
  return v;
}

function parseJson<T>(env: Env, name: string): T {
  try {
    return JSON.parse(required(env, name)) as T;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`${name} is not valid JSON`);
  }
}

/** An Ed25519 JWK; the private one must carry `d`, the public one must not. */
async function ed25519(env: Env, name: string, kind: "private" | "public") {
  const jwk = parseJson<JWK>(env, name);
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") throw new ConfigError(`${name} must be an Ed25519 (OKP) JWK`);
  if (kind === "private" && !jwk.d) throw new ConfigError(`${name} must be a private key`);
  if (kind === "public" && jwk.d) throw new ConfigError(`${name} must be the public key only`);
  return importJWK(jwk, "EdDSA") as Promise<CryptoKey | KeyObject>;
}

export function parseSigningJwks(env: Env): { keys: JWK[] } {
  const jwks = parseJson<{ keys?: JWK[] }>(env, "IDENTITY_OIDC_JWKS");
  const keys = jwks.keys ?? [];
  if (keys.length < 1 || keys.length > 2)
    throw new ConfigError("IDENTITY_OIDC_JWKS must hold 1 or 2 keys (2 only during rotation)");
  const kids = new Set<string>();
  for (const k of keys) {
    if (k.kty !== "EC" || k.crv !== "P-256" || !k.d)
      throw new ConfigError("IDENTITY_OIDC_JWKS keys must be private EC P-256 keys");
    if (!k.kid) throw new ConfigError("IDENTITY_OIDC_JWKS keys need a kid");
    if (kids.has(k.kid)) throw new ConfigError(`IDENTITY_OIDC_JWKS has a duplicate kid ${k.kid}`);
    kids.add(k.kid);
  }
  return { keys: keys.map((k) => ({ ...k, alg: "ES256", use: "sig" })) };
}

/** localhost, *.localhost, 127.0.0.0/8, ::1 and 0.0.0.0. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    h === "localhost" || h.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(h) || h === "::1" || h === "0.0.0.0"
  );
}

/**
 * Defence in depth (architect, OS-D1 review; CodeRabbit on #30): loopback
 * hand-off targets are allowed ONLY when NODE_ENV is exactly "development".
 * Anything else (production, a typo, an unset variable) refuses them, so a dev
 * env file copied into a deployment fails loudly at startup instead of
 * trusting the local dev login stub that signs in anyone.
 */
export function refuseLoopbackOutsideDevelopment(env: Env, urls: Record<string, string>): void {
  if (env.NODE_ENV === "development") return;
  for (const [name, url] of Object.entries(urls)) {
    if (isLoopbackHost(new URL(url).hostname)) {
      throw new ConfigError(
        `${name} points at a loopback host, which is only allowed with NODE_ENV=development (got "${env.NODE_ENV ?? ""}")`,
      );
    }
  }
}

export async function loadConfig(env: Env = process.env): Promise<IdentityConfig> {
  const issuer = required(env, "IDENTITY_ISSUER").replace(/\/$/, "");
  const issuerUrl = new URL(issuer);
  const local = issuerUrl.hostname === "localhost" || issuerUrl.hostname === "127.0.0.1";
  if (issuerUrl.protocol !== "https:" && !local) throw new ConfigError("IDENTITY_ISSUER must be https");

  const cookieKeys = required(env, "IDENTITY_COOKIE_KEYS")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  if (!cookieKeys.length || cookieKeys.some((k) => k.length < 32)) {
    throw new ConfigError("IDENTITY_COOKIE_KEYS must be comma-separated keys of at least 32 characters");
  }

  const method = env.IDENTITY_LOGIN_METHOD ?? "hub";
  if (method !== "hub" && method !== "local" && method !== "sms") {
    throw new ConfigError("IDENTITY_LOGIN_METHOD must be hub or local");
  }
  const login = method === "hub" ? await parseHubLogin(env, { local }) : parseLocalLogin(env, { local });
  refuseLoopbackOutsideDevelopment(env, {
    IDENTITY_ISSUER: issuer,
    ...(login.method === "hub" ? { IDENTITY_HUB_CONTINUE_URL: login.hubContinueUrl } : {}),
    ...(login.method === "local" ? { IDENTITY_HOME_URL: login.homeUrl } : {}),
    ...(login.method === "local" && login.adminConsoleUrl ? { IDENTITY_ADMIN_CONSOLE_URL: login.adminConsoleUrl } : {}),
  });

  const clientsFile = required(env, "IDENTITY_CLIENTS_FILE");
  let clientConfig: ClientConfigFile;
  try {
    clientConfig = JSON.parse(readFileSync(clientsFile, "utf8")) as ClientConfigFile;
  } catch {
    throw new ConfigError(`IDENTITY_CLIENTS_FILE (${clientsFile}) can't be read as JSON`);
  }

  const clients = loadClients(clientConfig, env, { allowLocalhost: local });
  const admission = admissionPolicies(clientConfig);
  // Public admission creates access in this service's own database, which Hub mode doesn't have. Refuse it
  // loudly rather than let a client look public while nobody is ever admitted.
  if (login.method === "hub") {
    const pub = [...admission].filter(([, policy]) => policy === "public").map(([id]) => id);
    if (pub.length)
      throw new ConfigError(
        `admission "public" needs IDENTITY_LOGIN_METHOD=local (set on: ${pub.join(", ")}); Hub mode has no per-client admission`,
      );
  }
  return {
    issuer,
    port: Number(env.PORT ?? 3000),
    redisUrl: required(env, "IDENTITY_REDIS_URL"),
    jwks: parseSigningJwks(env),
    cookieKeys,
    clients,
    apps: appLinks(clientConfig),
    admission,
    headless: headlessClients(clientConfig, clients),
    trustProxy: env.IDENTITY_TRUST_PROXY !== "false",
    login,
  };
}

async function parseHubLogin(env: Env, opts: { local: boolean }): Promise<HubLoginConfig> {
  const hubContinueUrl = required(env, "IDENTITY_HUB_CONTINUE_URL");
  if (new URL(hubContinueUrl).protocol !== "https:" && !opts.local)
    throw new ConfigError("IDENTITY_HUB_CONTINUE_URL must be https");
  return {
    method: "hub",
    accountsDatabaseUrl: required(env, "IDENTITY_ACCOUNTS_DATABASE_URL"),
    handoffPrivateKey: await ed25519(env, "IDENTITY_HANDOFF_PRIVATE_JWK", "private"),
    hubPublicKey: await ed25519(env, "IDENTITY_HUB_PUBLIC_JWK", "public"),
    hubContinueUrl,
  };
}

function integerIn(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

const devOnly = (env: Env, local: boolean) => env.NODE_ENV === "development" && local;

/**
 * The local sign-in's settings. Exported for tests; `local` = the issuer is on localhost.
 * IDENTITY_LOGIN_METHOD=sms (the first version) still works: it means local with SMS only.
 */
export function parseLocalLogin(env: Env, opts: { local: boolean }): LocalLoginConfig {
  const otpSecret = required(env, "IDENTITY_OTP_SECRET");
  if (otpSecret.length < 32) throw new ConfigError("IDENTITY_OTP_SECRET must be at least 32 characters");

  const rawMethods = env.IDENTITY_SIGN_IN_METHODS ?? (env.IDENTITY_LOGIN_METHOD === "sms" ? "sms" : "email,passkey");
  const methods = new Set(
    rawMethods
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean),
  );
  for (const m of methods) {
    if (m !== "email" && m !== "passkey" && m !== "sms" && m !== "google") {
      throw new ConfigError("IDENTITY_SIGN_IN_METHODS must list email, google, passkey and/or sms");
    }
  }
  if (!methods.has("email") && !methods.has("sms") && !methods.has("google")) {
    // A passkey is added by someone already signed in, so there must be a first way in.
    throw new ConfigError(
      "IDENTITY_SIGN_IN_METHODS needs email, google or sms (passkeys are added after a first sign-in)",
    );
  }

  const homeUrl = env.IDENTITY_HOME_URL ?? "https://asafarim.site/";
  let home: URL;
  try {
    home = new URL(homeUrl);
  } catch {
    throw new ConfigError("IDENTITY_HOME_URL must be a URL");
  }
  if (home.protocol !== "https:" && !(opts.local && isLoopbackHost(home.hostname)))
    throw new ConfigError("IDENTITY_HOME_URL must be https");

  let adminConsoleUrl: string | undefined;
  if (env.IDENTITY_ADMIN_CONSOLE_URL) {
    let admin: URL;
    try {
      admin = new URL(env.IDENTITY_ADMIN_CONSOLE_URL);
    } catch {
      throw new ConfigError("IDENTITY_ADMIN_CONSOLE_URL must be a URL");
    }
    if (admin.protocol !== "https:" && !(opts.local && isLoopbackHost(admin.hostname)))
      throw new ConfigError("IDENTITY_ADMIN_CONSOLE_URL must be https");
    adminConsoleUrl = admin.href;
  }

  const auditReaders = (env.IDENTITY_AUDIT_READERS ?? "core-admin")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  if (auditReaders.some((c) => !/^[A-Za-z0-9._-]{1,64}$/.test(c)))
    throw new ConfigError("IDENTITY_AUDIT_READERS must be comma-separated client ids");

  const bootstrapAdmin: Identity[] = [];
  if (env.IDENTITY_BOOTSTRAP_ADMIN_EMAIL) {
    const email = normalizeEmail(env.IDENTITY_BOOTSTRAP_ADMIN_EMAIL);
    if (!email) throw new ConfigError("IDENTITY_BOOTSTRAP_ADMIN_EMAIL must be an email address");
    bootstrapAdmin.push({ method: "email", identifier: email });
  }
  if (env.IDENTITY_BOOTSTRAP_ADMIN_PHONE) {
    const phone = normalizePhone(env.IDENTITY_BOOTSTRAP_ADMIN_PHONE);
    if (!phone || !isE164(phone))
      throw new ConfigError("IDENTITY_BOOTSTRAP_ADMIN_PHONE must be a full international number (+32…)");
    bootstrapAdmin.push({ method: "phone", identifier: phone });
  }

  let email: LocalLoginConfig["email"] = null;
  if (methods.has("email")) {
    const dailyLimit = integerIn(env, "IDENTITY_EMAIL_DAILY_LIMIT", 500, 1, 100_000);
    if ((env.IDENTITY_EMAIL_PROVIDER ?? "smtp") === "dev-log") {
      if (!devOnly(env, opts.local))
        throw new ConfigError("IDENTITY_EMAIL_PROVIDER=dev-log is only allowed with NODE_ENV=development on localhost");
      email = { mailer: { kind: "dev-log" }, dailyLimit };
    } else {
      const host = required(env, "IDENTITY_SMTP_HOST");
      const port = integerIn(env, "IDENTITY_SMTP_PORT", 465, 1, 65_535);
      const security = (env.IDENTITY_SMTP_SECURITY ?? (port === 465 ? "tls" : "starttls")) as SmtpSecurity;
      if (security !== "tls" && security !== "starttls" && security !== "none")
        throw new ConfigError("IDENTITY_SMTP_SECURITY must be tls, starttls or none");
      if (security === "none" && !isLoopbackHost(host))
        throw new ConfigError("IDENTITY_SMTP_SECURITY=none is only allowed for a loopback host");
      const user = env.IDENTITY_SMTP_USER;
      const password = env.IDENTITY_SMTP_PASSWORD;
      if (Boolean(user) !== Boolean(password))
        throw new ConfigError("IDENTITY_SMTP_USER and IDENTITY_SMTP_PASSWORD: both or neither");
      const from = required(env, "IDENTITY_SMTP_FROM");
      if (!/^[^\r\n]+$/.test(from) || !normalizeEmail(/<([^<>]+)>\s*$/.exec(from)?.[1] ?? from))
        throw new ConfigError("IDENTITY_SMTP_FROM must be an address or Name <address>");
      // A private CA to trust for this mail server (a PEM file), e.g. a QA stack's mail sink with its own
      // certificate. TLS is still required and still verified, against that CA instead of the public roots.
      const caFile = env.IDENTITY_SMTP_CA_FILE;
      let ca: string | undefined;
      if (caFile) {
        try {
          ca = readFileSync(caFile, "utf8");
        } catch {
          throw new ConfigError("IDENTITY_SMTP_CA_FILE could not be read");
        }
        if (!ca.includes("-----BEGIN CERTIFICATE-----"))
          throw new ConfigError("IDENTITY_SMTP_CA_FILE must hold a PEM certificate");
      }
      email = {
        mailer: {
          kind: "smtp",
          smtp: { host, port, security, from, ...(user && password ? { user, password } : {}), ...(ca ? { ca } : {}) },
        },
        dailyLimit,
      };
    }
  }

  let google: GoogleConfig | null = null;
  if (methods.has("google")) {
    const clientId = required(env, "IDENTITY_GOOGLE_CLIENT_ID");
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId))
      throw new ConfigError("IDENTITY_GOOGLE_CLIENT_ID must end with .apps.googleusercontent.com");
    const clientSecret = required(env, "IDENTITY_GOOGLE_CLIENT_SECRET");
    if (clientSecret.length < 16 || /\s/.test(clientSecret))
      throw new ConfigError("IDENTITY_GOOGLE_CLIENT_SECRET doesn't look like a client secret");
    google = { clientId, clientSecret };
  }

  let sms: LocalLoginConfig["sms"] = null;
  if (methods.has("sms")) {
    let allowedPrefixes: string[];
    try {
      allowedPrefixes = parsePrefixes(env.IDENTITY_SMS_ALLOWED_PREFIXES ?? "+32");
    } catch {
      throw new ConfigError("IDENTITY_SMS_ALLOWED_PREFIXES must be a comma-separated list like +32,+31");
    }
    const provider = env.IDENTITY_SMS_PROVIDER ?? "twilio";
    let sender: NonNullable<LocalLoginConfig["sms"]>["sender"];
    if (provider === "twilio") {
      const accountSid = required(env, "IDENTITY_TWILIO_ACCOUNT_SID");
      if (!/^AC[0-9a-f]{32}$/i.test(accountSid))
        throw new ConfigError("IDENTITY_TWILIO_ACCOUNT_SID must look like AC…");
      sender = {
        provider: "twilio",
        twilio: {
          accountSid,
          authToken: required(env, "IDENTITY_TWILIO_AUTH_TOKEN"),
          from: required(env, "IDENTITY_TWILIO_FROM"),
        },
      };
    } else if (provider === "dev-log") {
      if (!devOnly(env, opts.local))
        throw new ConfigError("IDENTITY_SMS_PROVIDER=dev-log is only allowed with NODE_ENV=development on localhost");
      sender = { provider: "dev-log" };
    } else {
      throw new ConfigError("IDENTITY_SMS_PROVIDER must be twilio or dev-log");
    }
    sms = { sender, allowedPrefixes, dailyLimit: integerIn(env, "IDENTITY_SMS_DAILY_LIMIT", 200, 1, 100_000) };
  }

  return {
    method: "local",
    databaseUrl: required(env, "IDENTITY_DATABASE_URL"),
    otpSecret,
    homeUrl: home.href,
    ...(adminConsoleUrl ? { adminConsoleUrl } : {}),
    auditReaders,
    bootstrapAdmin,
    passkeys: methods.has("passkey"),
    google,
    email,
    sms,
  };
}
