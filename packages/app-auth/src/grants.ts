/**
 * `@asafarim/app-auth/grants`: the app's own roles for its own users, in its own database (migration 2). Optional: an
 * app with its own authorization store doesn't need it.
 *
 *   const grants = createGrants({ db: pool, roles: ["knowledge.author", "knowledge.editor"] });
 *   await grants.grant({ email: "a@example.com", role: "knowledge.editor", by: "cli" });
 *   const roles = await grants.rolesOf(user.id);   // only roles in `roles`
 *
 * Grants are by account: the person registers first (the e-mail must already belong to an account), so a grant never
 * creates an account and an address nobody has verified can't be given a role.
 */
import type { Queryable } from "./config.ts";
import { normalizeEmail } from "./email.ts";

export interface GrantRow {
  email: string;
  role: string;
  grantedBy: string;
  createdAt: string;
}

export type GrantResult =
  { ok: true; changed: boolean } | { ok: false; error: "no_account" | "unknown_role" | "invalid_email" };

export interface Grants {
  /** The user's roles, limited to the configured ones. */
  rolesOf(userId: string): Promise<string[]>;
  grant(input: { email: string; role: string; by: string }): Promise<GrantResult>;
  revoke(input: { email: string; role: string; by: string }): Promise<GrantResult>;
  list(): Promise<GrantRow[]>;
}

export function createGrants(o: { db: Queryable; roles: readonly string[] }): Grants {
  const known = new Set(o.roles);
  if (known.size === 0) throw new Error("@asafarim/app-auth/grants: roles must list at least one role");

  async function audit(event: string, userId: string, outcome: string) {
    await o.db
      .query("INSERT INTO app_auth_audit (event, user_id, outcome) VALUES ($1, $2, $3)", [event, userId, outcome])
      .catch(() => undefined);
  }

  async function target(
    email: string,
    role: string,
  ): Promise<{ userId: string } | { error: "no_account" | "unknown_role" | "invalid_email" }> {
    if (!known.has(role)) return { error: "unknown_role" };
    const e = normalizeEmail(email);
    if (!e) return { error: "invalid_email" };
    const { rows } = await o.db.query<{ id: string }>("SELECT id FROM app_auth_users WHERE email = $1", [e]);
    return rows[0] ? { userId: rows[0].id } : { error: "no_account" };
  }

  return {
    async rolesOf(userId) {
      const { rows } = await o.db.query<{ role: string }>(
        "SELECT role FROM app_auth_grants WHERE user_id = $1 ORDER BY role",
        [userId],
      );
      return rows.map((r) => r.role).filter((r) => known.has(r));
    },
    async grant({ email, role, by }) {
      const t = await target(email, role);
      if ("error" in t) return { ok: false, error: t.error };
      const r = await o.db.query(
        "INSERT INTO app_auth_grants (user_id, role, granted_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [t.userId, role, by.slice(0, 120) || "unknown"],
      );
      const changed = (r.rowCount ?? 0) === 1;
      if (changed) await audit("grant.add", t.userId, role);
      return { ok: true, changed };
    },
    async revoke({ email, role }) {
      const t = await target(email, role);
      if ("error" in t) return { ok: false, error: t.error };
      const r = await o.db.query("DELETE FROM app_auth_grants WHERE user_id = $1 AND role = $2", [t.userId, role]);
      const changed = (r.rowCount ?? 0) === 1;
      if (changed) await audit("grant.remove", t.userId, role);
      return { ok: true, changed };
    },
    async list() {
      const { rows } = await o.db.query<{ email: string; role: string; granted_by: string; created_at: Date | string }>(
        `SELECT u.email, g.role, g.granted_by, g.created_at FROM app_auth_grants g JOIN app_auth_users u ON u.id = g.user_id
          ORDER BY u.email, g.role`,
      );
      return rows.map((r) => ({
        email: r.email,
        role: r.role,
        grantedBy: r.granted_by,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    },
  };
}
