/**
 * How Knowledge signs people in (#481), chosen by KNOWLEDGE_AUTH_MODE:
 *
 *  - `oidc` (the default): through core/identity with Auth.js; permissions from core-api.
 *  - `app-auth`: Knowledge's own accounts through @asafarim/app-auth. Registration, e-mail codes, passkeys and sessions
 *    all run on Knowledge's own origin, in Knowledge's own database; roles are Knowledge's own grants. No identity
 *    service, no redirect to another domain (asafarim-docs same-origin contract and design).
 *
 * Pure (env in, settings out) so it is unit-tested; a half-configured app-auth deploy throws at start-up.
 */

export type AuthMode = "oidc" | "app-auth";

export function authMode(env: Record<string, string | undefined> = process.env): AuthMode {
  const v = env.KNOWLEDGE_AUTH_MODE?.trim();
  if (!v || v === "oidc") return "oidc";
  if (v === "app-auth") return "app-auth";
  throw new Error('KNOWLEDGE_AUTH_MODE must be "oidc" (the default) or "app-auth"');
}

export interface AppAuthSettings {
  secret: string;
  smtp: {
    host: string;
    port: number;
    security: "tls" | "starttls" | "none";
    user?: string;
    password?: string;
    from: string;
    caFile?: string;
  };
}

export function appAuthSettings(env: Record<string, string | undefined> = process.env): AppAuthSettings {
  const secret = env.KNOWLEDGE_APP_AUTH_SECRET?.trim() ?? "";
  if (secret.length < 32)
    throw new Error("KNOWLEDGE_APP_AUTH_SECRET of at least 32 characters is required for app-auth");
  const host = env.KNOWLEDGE_SMTP_HOST?.trim();
  const from = env.KNOWLEDGE_SMTP_FROM?.trim();
  if (!host || !from) throw new Error("KNOWLEDGE_SMTP_HOST and KNOWLEDGE_SMTP_FROM are required for app-auth");
  const security = (env.KNOWLEDGE_SMTP_SECURITY?.trim() || "starttls") as AppAuthSettings["smtp"]["security"];
  if (!["tls", "starttls", "none"].includes(security))
    throw new Error('KNOWLEDGE_SMTP_SECURITY must be "tls", "starttls" or "none"');
  const port = Number(env.KNOWLEDGE_SMTP_PORT?.trim() || (security === "tls" ? 465 : 587));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("KNOWLEDGE_SMTP_PORT must be a port number");
  const user = env.KNOWLEDGE_SMTP_USER?.trim() || undefined;
  const password = env.KNOWLEDGE_SMTP_PASSWORD || undefined;
  if (Boolean(user) !== Boolean(password))
    throw new Error("KNOWLEDGE_SMTP_USER and KNOWLEDGE_SMTP_PASSWORD go together");
  return {
    secret,
    smtp: { host, port, security, user, password, from, caFile: env.KNOWLEDGE_SMTP_CA_FILE?.trim() || undefined },
  };
}

/** The permissions a set of roles grants, by the manifest's role table. Unknown roles grant nothing. */
export function permissionsFor(roles: readonly string[], table: readonly { key: string; grants: readonly string[] }[]) {
  const out = new Set<string>();
  for (const role of table) if (roles.includes(role.key)) for (const p of role.grants) out.add(p);
  return [...out].sort();
}
