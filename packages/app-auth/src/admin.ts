/**
 * `@asafarim/app-auth/admin`: server-side account administration for one installation, for the app's own admin code,
 * CLIs and migrators. Nothing here is reachable over HTTP. It needs only the database, so a migrator can use it without
 * the app's mailer or secret.
 *
 *   const admin = createAdmin(pool);
 *   await admin.createUser({ email: "pharmacist@example.com" });   // invite-only apps (allowSignup: false)
 *   await admin.importPasskey({ userId, credentialId, publicKey, … }); // moving from another auth library
 *   await admin.resetUser(userId);   // lost passkeys: deletes them, ends sessions; the person re-enrols by e-mail code
 */
import type { Queryable } from "./config.ts";
import { normalizeEmail } from "./email.ts";
import { canTransact, inTransaction } from "./store.ts";

export interface ImportedPasskey {
  userId: string;
  /** base64url, as WebAuthn reports it. */
  credentialId: string;
  /** The COSE public key bytes (what `@simplewebauthn/server` stores as `credential.publicKey`). */
  publicKey: Uint8Array;
  counter: number;
  transports?: string[];
  deviceType?: "singleDevice" | "multiDevice";
  backedUp?: boolean;
  name?: string;
  createdAt?: Date;
}

export interface AppAuthAdmin {
  /**
   * Creates an account for this address, or returns the existing one. `id`: keep an id from another system (a
   * migration); refused when that id already belongs to another address.
   */
  createUser(input: { email: string; id?: string; disabled?: boolean }): Promise<{ id: string; created: boolean }>;
  /** Adds a passkey made elsewhere for the same RP ID. Idempotent on the credential id; false when it already existed. */
  importPasskey(passkey: ImportedPasskey): Promise<boolean>;
  /**
   * Lost passkeys: deletes all of the user's passkeys, ends their sessions and voids their codes, in one transaction.
   * In `signIn: "passkey"` mode the person can then enrol a new passkey with an e-mail code. Returns what was removed.
   */
  resetUser(userId: string): Promise<{ passkeys: number; sessions: number }>;
  /** Disables (or re-enables) an account. Disabling ends its sessions. False when there is no such user. */
  setDisabled(userId: string, disabled: boolean): Promise<boolean>;
  /** Ends every session of this user. */
  revokeUser(userId: string): Promise<number>;
}

export class AppAuthAdminError extends Error {
  constructor(
    readonly code: "invalid_email" | "invalid_id" | "id_taken" | "invalid_passkey",
    message: string,
  ) {
    super(`@asafarim/app-auth: ${message}`);
    this.name = "AppAuthAdminError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL = /^[A-Za-z0-9_-]{16,1366}$/;

export function createAdmin(db: Queryable, options: { now?: () => number } = {}): AppAuthAdmin {
  const now = () => new Date((options.now ?? Date.now)()).toISOString();
  /** One transaction with a pool; with a `{ query }` wrapper the same statements one by one (each is safe alone). */
  const atomically = <T>(work: (tx: Queryable) => Promise<T>) => (canTransact(db) ? inTransaction(db, work) : work(db));

  return {
    async createUser({ email: raw, id, disabled = false }) {
      const email = normalizeEmail(raw);
      if (!email) throw new AppAuthAdminError("invalid_email", "createUser: not an e-mail address");
      if (id !== undefined && !UUID.test(id))
        throw new AppAuthAdminError("invalid_id", "createUser: id must be a UUID");
      const existing = await db.query<{ id: string }>("SELECT id FROM app_auth_users WHERE email = $1", [email]);
      if (existing.rows[0]) {
        if (id !== undefined && existing.rows[0].id !== id)
          throw new AppAuthAdminError("id_taken", "createUser: this address already has an account with another id");
        return { id: existing.rows[0].id, created: false };
      }
      const ins = await db.query<{ id: string }>(
        `INSERT INTO app_auth_users (id, email, created_at, disabled_at)
         VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, CASE WHEN $4 THEN $3::timestamptz END)
         ON CONFLICT DO NOTHING RETURNING id`,
        [id ?? null, email, now(), disabled],
      );
      if (ins.rows[0]) return { id: ins.rows[0].id, created: true };
      // A race on the address returns the winner; a taken id is an error.
      const again = await db.query<{ id: string }>("SELECT id FROM app_auth_users WHERE email = $1", [email]);
      if (again.rows[0] && (id === undefined || again.rows[0].id === id))
        return { id: again.rows[0].id, created: false };
      throw new AppAuthAdminError("id_taken", "createUser: this id already belongs to another account");
    },

    async importPasskey(p) {
      if (!UUID.test(p.userId)) throw new AppAuthAdminError("invalid_passkey", "importPasskey: userId must be a UUID");
      if (!BASE64URL.test(p.credentialId))
        throw new AppAuthAdminError("invalid_passkey", "importPasskey: credentialId must be base64url");
      if (!(p.publicKey instanceof Uint8Array) || p.publicKey.length < 16)
        throw new AppAuthAdminError("invalid_passkey", "importPasskey: publicKey must be the COSE key bytes");
      if (!Number.isSafeInteger(p.counter) || p.counter < 0)
        throw new AppAuthAdminError("invalid_passkey", "importPasskey: counter must be a non-negative integer");
      const name = (p.name ?? "").trim().slice(0, 60) || "Passkey";
      const r = await db.query(
        `INSERT INTO app_auth_passkeys (user_id, credential_id, public_key, counter, transports, device_type, backed_up, name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (credential_id) DO NOTHING`,
        [
          p.userId,
          p.credentialId,
          Buffer.from(p.publicKey),
          p.counter,
          p.transports ?? [],
          p.deviceType ?? "singleDevice",
          p.backedUp ?? false,
          name,
          (p.createdAt ?? new Date((options.now ?? Date.now)())).toISOString(),
        ],
      );
      return (r.rowCount ?? 0) === 1;
    },

    async resetUser(userId) {
      return atomically(async (tx) => {
        const at = now();
        await tx.query("SELECT id FROM app_auth_users WHERE id = $1 FOR UPDATE", [userId]);
        const keys = await tx.query("DELETE FROM app_auth_passkeys WHERE user_id = $1", [userId]);
        const sessions = await tx.query(
          "UPDATE app_auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL",
          [userId, at],
        );
        await tx.query(
          `UPDATE app_auth_codes SET consumed_at = $2
            WHERE consumed_at IS NULL AND email = (SELECT email FROM app_auth_users WHERE id = $1)`,
          [userId, at],
        );
        await tx.query(
          "INSERT INTO app_auth_audit (event, user_id, outcome, at) VALUES ('admin.reset', $1, 'ok', $2)",
          [userId, at],
        );
        return { passkeys: keys.rowCount ?? 0, sessions: sessions.rowCount ?? 0 };
      });
    },

    async setDisabled(userId, disabled) {
      return atomically(async (tx) => {
        const at = now();
        const r = await tx.query(
          `UPDATE app_auth_users SET disabled_at = CASE WHEN $2 THEN COALESCE(disabled_at, $3::timestamptz) END
            WHERE id = $1`,
          [userId, disabled, at],
        );
        if ((r.rowCount ?? 0) === 0) return false;
        if (disabled)
          await tx.query("UPDATE app_auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL", [
            userId,
            at,
          ]);
        await tx.query("INSERT INTO app_auth_audit (event, user_id, outcome, at) VALUES ($1, $2, 'ok', $3)", [
          disabled ? "admin.disable" : "admin.enable",
          userId,
          at,
        ]);
        return true;
      });
    },

    async revokeUser(userId) {
      const r = await db.query(
        "UPDATE app_auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL",
        [userId, now()],
      );
      return r.rowCount ?? 0;
    },
  };
}
