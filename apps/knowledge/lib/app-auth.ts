import "server-only";
/**
 * Knowledge's own accounts (#481, KNOWLEDGE_AUTH_MODE=app-auth): one @asafarim/app-auth installation on Knowledge's
 * own origin (KNOWLEDGE_PUBLIC_ORIGIN), database (DATABASE_URL) and mail server (KNOWLEDGE_SMTP_*), and Knowledge's
 * own roles (the manifest's) through its grants. Nothing here talks to another service.
 */
import { readFileSync } from "node:fs";
import { type AppAuth, createAppAuth, smtpMailer } from "@asafarim/app-auth/server";
import { type Grants, createGrants } from "@asafarim/app-auth/grants";
import manifest from "../platform.app";
import { appAuthSettings } from "./auth-mode";
import { db } from "./db";
import { publicOrigin } from "./site";

/** The manifest's roles: what a grant may name, and the permissions each one carries. */
export const ROLE_TABLE: readonly { key: string; grants: readonly string[] }[] = manifest.roles.map((r) => ({
  key: r.key,
  grants: r.grants,
}));

let runtime: { auth: AppAuth; grants: Grants } | undefined;

export function knowledgeAppAuth(): { auth: AppAuth; grants: Grants } {
  if (runtime) return runtime;
  const s = appAuthSettings();
  const origin = publicOrigin();
  // One pool for the app; app-auth gets a view of it that waits for Knowledge's own preparation (lib/db.ts).
  const queryable = {
    query: async (text: string, params?: unknown[]) => (await db()).query(text, params) as never,
  };
  const auth = createAppAuth({
    origin,
    appName: "ASafariM Knowledge",
    db: queryable,
    secret: s.secret,
    mailer: smtpMailer({
      host: s.smtp.host,
      port: s.smtp.port,
      security: s.smtp.security,
      user: s.smtp.user,
      password: s.smtp.password,
      from: s.smtp.from,
      heloName: new URL(origin).hostname,
      ca: s.smtp.caFile ? readFileSync(s.smtp.caFile) : undefined,
    }),
    trustProxy: true,
  });
  const grants = createGrants({ db: queryable, roles: ROLE_TABLE.map((r) => r.key) });
  runtime = { auth, grants };
  return runtime;
}
