/**
 * The data layer: users, codes, sessions, passkeys, challenges, limits, audit. Every write that must not happen twice is
 * one conditional statement (`UPDATE … WHERE … RETURNING`), so concurrent requests can't double-spend a code or a
 * challenge.
 */
import type { Queryable, ResolvedConfig } from "./config.ts";
import { hmac } from "./crypto.ts";

export interface User {
  id: string;
  email: string;
  disabled: boolean;
}

export type SessionMethod = "code" | "passkey" | "enrolment";

export interface SessionRow {
  userId: string;
  email: string;
  method: SessionMethod;
  authenticatedAt: number;
  /** When this session last proved a passkey (its sign-in or a confirm); null: never. */
  passkeyCheckedAt: number | null;
  lastSeenAt: number;
  expiresAt: number;
  revoked: boolean;
  disabled: boolean;
}

export interface PasskeyRow {
  id: string;
  userId: string;
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

const ts = (v: unknown) => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());
const iso = (ms: number) => new Date(ms).toISOString();

type PoolLike = Queryable & { connect: () => Promise<Queryable & { release(): void }> };

/** True when `db` can lend a connection for a transaction (a `pg.Pool`). A `{ query }` wrapper can't. */
export const canTransact = (db: Queryable): db is PoolLike => typeof (db as Partial<PoolLike>).connect === "function";

/**
 * Runs `work` in one transaction on a connection of its own. Each statement inside sees the rows committed before it,
 * so a row lock taken first serializes whatever follows. Never `BEGIN` on a bare `query()` of a pool: the statements
 * could land on different connections and leave one inside an open transaction.
 */
export async function inTransaction<T>(db: PoolLike, work: (tx: Queryable) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    const result = await work(tx);
    await tx.query("COMMIT");
    return result;
  } catch (err) {
    await tx.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

export function createStore(c: ResolvedConfig) {
  const db: Queryable = c.db;

  return {
    // --- users
    async userByEmail(email: string): Promise<User | null> {
      const { rows } = await db.query<{ id: string; email: string; disabled_at: unknown }>(
        "SELECT id, email, disabled_at FROM app_auth_users WHERE email = $1",
        [email],
      );
      const r = rows[0];
      return r ? { id: r.id, email: r.email, disabled: r.disabled_at !== null } : null;
    },

    async userById(id: string): Promise<User | null> {
      const { rows } = await db.query<{ id: string; email: string; disabled_at: unknown }>(
        "SELECT id, email, disabled_at FROM app_auth_users WHERE id = $1",
        [id],
      );
      const r = rows[0];
      return r ? { id: r.id, email: r.email, disabled: r.disabled_at !== null } : null;
    },

    /** The user for this address, created when missing (race-safe). */
    async ensureUser(email: string): Promise<{ user: User; created: boolean }> {
      const ins = await db.query<{ id: string }>(
        "INSERT INTO app_auth_users (email, created_at) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id",
        [email, iso(c.now())],
      );
      if (ins.rows[0]) return { user: { id: ins.rows[0].id, email, disabled: false }, created: true };
      const existing = await this.userByEmail(email);
      if (!existing) throw new Error("user vanished during sign-in");
      return { user: existing, created: false };
    },

    // --- codes
    /** Voids every live code for this address (after one was redeemed). */
    async voidCodes(email: string): Promise<void> {
      await db.query("UPDATE app_auth_codes SET consumed_at = $2 WHERE email = $1 AND consumed_at IS NULL", [
        email,
        iso(c.now()),
      ]);
    },

    async insertCode(id: string, email: string, purpose: string, codeHash: string | null, ttlMs: number) {
      const now = c.now();
      await db.query(
        "INSERT INTO app_auth_codes (id, email, purpose, code_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
        [id, email, purpose, codeHash, iso(now + ttlMs), iso(now)],
      );
    },

    async consumeCode(id: string): Promise<void> {
      await db.query("UPDATE app_auth_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL", [
        id,
        iso(c.now()),
      ]);
    },

    /**
     * Counts one attempt on a live code and returns it, or says why there is none. The attempt is counted before the
     * comparison, so parallel guesses can't exceed the limit.
     */
    async attemptCode(
      id: string,
      maxAttempts: number,
    ): Promise<
      | { ok: true; email: string; purpose: "signin" | "register"; codeHash: string | null; attempts: number }
      | { ok: false; reason: "expired" | "used" | "too_many" | "unknown" }
    > {
      const now = iso(c.now());
      const { rows } = await db.query<{
        email: string;
        purpose: "signin" | "register";
        code_hash: string | null;
        attempts: number;
      }>(
        `UPDATE app_auth_codes SET attempts = attempts + 1
          WHERE id = $1 AND consumed_at IS NULL AND expires_at > $2 AND attempts < $3
          RETURNING email, purpose, code_hash, attempts`,
        [id, now, maxAttempts],
      );
      const r = rows[0];
      if (r)
        return { ok: true, email: r.email, purpose: r.purpose, codeHash: r.code_hash, attempts: Number(r.attempts) };
      const why = await db.query<{ consumed_at: unknown; expires_at: unknown; attempts: number }>(
        "SELECT consumed_at, expires_at, attempts FROM app_auth_codes WHERE id = $1",
        [id],
      );
      const w = why.rows[0];
      if (!w) return { ok: false, reason: "unknown" };
      if (Number(w.attempts) >= maxAttempts) return { ok: false, reason: "too_many" };
      if (w.consumed_at !== null) return { ok: false, reason: "used" };
      return { ok: false, reason: "expired" };
    },

    /** Marks a matched code used, exactly once. False when another request got there first. */
    async redeemCode(id: string): Promise<boolean> {
      const r = await db.query(
        "UPDATE app_auth_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL RETURNING id",
        [id, iso(c.now())],
      );
      return (r.rowCount ?? 0) === 1;
    },

    // --- sessions
    /** A new session. `maxMs` shortens it below the absolute bound (an enrolment session). A passkey sign-in counts as a passkey check. */
    async createSession(id: string, userId: string, method: SessionMethod, maxMs?: number): Promise<number> {
      const now = c.now();
      const expires = now + Math.min(c.absoluteMs, maxMs ?? Infinity);
      await db.query(
        `INSERT INTO app_auth_sessions (id, user_id, method, created_at, authenticated_at, last_seen_at, expires_at, passkey_checked_at)
         VALUES ($1, $2, $3, $4, $4, $4, $5, $6)`,
        [id, userId, method, iso(now), iso(expires), method === "passkey" ? iso(now) : null],
      );
      return expires;
    },

    /** Records a passkey check on a live session (a confirm). */
    async markPasskeyChecked(id: string): Promise<void> {
      await db.query("UPDATE app_auth_sessions SET passkey_checked_at = $2 WHERE id = $1 AND revoked_at IS NULL", [
        id,
        iso(c.now()),
      ]);
    },

    async session(id: string): Promise<SessionRow | null> {
      const { rows } = await db.query<{
        user_id: string;
        email: string;
        method: SessionMethod;
        authenticated_at: unknown;
        passkey_checked_at: unknown;
        last_seen_at: unknown;
        expires_at: unknown;
        revoked_at: unknown;
        disabled_at: unknown;
      }>(
        `SELECT s.user_id, u.email, s.method, s.authenticated_at, s.passkey_checked_at, s.last_seen_at, s.expires_at, s.revoked_at, u.disabled_at
           FROM app_auth_sessions s JOIN app_auth_users u ON u.id = s.user_id WHERE s.id = $1`,
        [id],
      );
      const r = rows[0];
      if (!r) return null;
      return {
        userId: r.user_id,
        email: r.email,
        method: r.method,
        authenticatedAt: ts(r.authenticated_at),
        passkeyCheckedAt: r.passkey_checked_at === null ? null : ts(r.passkey_checked_at),
        lastSeenAt: ts(r.last_seen_at),
        expiresAt: ts(r.expires_at),
        revoked: r.revoked_at !== null,
        disabled: r.disabled_at !== null,
      };
    },

    async touchSession(id: string): Promise<void> {
      await db.query("UPDATE app_auth_sessions SET last_seen_at = $2 WHERE id = $1 AND revoked_at IS NULL", [
        id,
        iso(c.now()),
      ]);
    },

    async revokeSession(id: string): Promise<void> {
      await db.query("UPDATE app_auth_sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL", [
        id,
        iso(c.now()),
      ]);
    },

    async revokeUserSessions(userId: string): Promise<number> {
      const r = await db.query(
        "UPDATE app_auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL",
        [userId, iso(c.now())],
      );
      return r.rowCount ?? 0;
    },

    // --- passkeys
    async passkeys(userId: string): Promise<PasskeyRow[]> {
      const { rows } = await db.query<Record<string, unknown>>(
        "SELECT * FROM app_auth_passkeys WHERE user_id = $1 ORDER BY created_at",
        [userId],
      );
      return rows.map(toPasskey);
    },

    async passkeyCount(userId: string): Promise<number> {
      const { rows } = await db.query<{ n: string }>("SELECT count(*) AS n FROM app_auth_passkeys WHERE user_id = $1", [
        userId,
      ]);
      return Number(rows[0]?.n ?? 0);
    },

    async passkeyByCredential(credentialId: string): Promise<PasskeyRow | null> {
      const { rows } = await db.query<Record<string, unknown>>(
        "SELECT * FROM app_auth_passkeys WHERE credential_id = $1",
        [credentialId],
      );
      return rows[0] ? toPasskey(rows[0]) : null;
    },

    async addPasskey(p: Omit<PasskeyRow, "id" | "createdAt" | "lastUsedAt">): Promise<string> {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO app_auth_passkeys (user_id, credential_id, public_key, counter, transports, device_type, backed_up, name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          p.userId,
          p.credentialId,
          Buffer.from(p.publicKey),
          p.counter,
          p.transports,
          p.deviceType,
          p.backedUp,
          p.name,
          iso(c.now()),
        ],
      );
      return rows[0]!.id;
    },

    async usePasskey(id: string, counter: number): Promise<void> {
      // GREATEST: two sign-ins racing can never move the counter backwards.
      await db.query("UPDATE app_auth_passkeys SET counter = GREATEST(counter, $2), last_used_at = $3 WHERE id = $1", [
        id,
        counter,
        iso(c.now()),
      ]);
    },

    async renamePasskey(userId: string, id: string, name: string): Promise<boolean> {
      const r = await db.query("UPDATE app_auth_passkeys SET name = $3 WHERE id = $2 AND user_id = $1", [
        userId,
        id,
        name,
      ]);
      return (r.rowCount ?? 0) === 1;
    },

    /**
     * Deletes one of the user's passkeys. `before` runs after the checks and before the delete (the app's audit); if it
     * throws, nothing is deleted. With `keepOne` (passkey-only mode, which requires a pool), never the last one: the
     * user row is locked first, so two removals racing for the last two passkeys can't both succeed.
     */
    async removePasskey(
      userId: string,
      id: string,
      keepOne: boolean,
      before: () => Promise<void>,
    ): Promise<"deleted" | "not_found" | "last_passkey"> {
      if (!keepOne) {
        const own = await db.query("SELECT 1 FROM app_auth_passkeys WHERE id = $2 AND user_id = $1", [userId, id]);
        if ((own.rowCount ?? 0) === 0) return "not_found";
        await before();
        const r = await db.query("DELETE FROM app_auth_passkeys WHERE id = $2 AND user_id = $1", [userId, id]);
        return (r.rowCount ?? 0) === 1 ? "deleted" : "not_found";
      }
      if (!canTransact(db)) throw new Error("passkey-only mode needs a pg.Pool");
      return inTransaction(db, async (tx) => {
        await tx.query("SELECT id FROM app_auth_users WHERE id = $1 FOR UPDATE", [userId]);
        const { rows } = await tx.query<{ id: string }>("SELECT id FROM app_auth_passkeys WHERE user_id = $1", [
          userId,
        ]);
        if (!rows.some((r) => r.id === id)) return "not_found";
        if (keepOne && rows.length <= 1) return "last_passkey";
        await before();
        await tx.query("DELETE FROM app_auth_passkeys WHERE id = $2 AND user_id = $1", [userId, id]);
        return "deleted";
      });
    },

    /** Deletes a passkey that was just added (its audit event failed). */
    async dropPasskey(id: string): Promise<void> {
      await db.query("DELETE FROM app_auth_passkeys WHERE id = $1", [id]);
    },

    // --- challenges
    async insertChallenge(
      id: string,
      kind: "passkey_register" | "passkey_login" | "passkey_confirm",
      challenge: string,
      userId: string | null,
    ) {
      await db.query(
        "INSERT INTO app_auth_challenges (id, kind, challenge, user_id, expires_at) VALUES ($1, $2, $3, $4, $5)",
        [id, kind, challenge, userId, iso(c.now() + 5 * 60_000)],
      );
    },

    /** Takes a live challenge of this kind exactly once. */
    async takeChallenge(id: string, kind: string): Promise<{ challenge: string; userId: string | null } | null> {
      const now = iso(c.now());
      const { rows } = await db.query<{ challenge: string; user_id: string | null }>(
        `UPDATE app_auth_challenges SET consumed_at = $3
          WHERE id = $1 AND kind = $2 AND consumed_at IS NULL AND expires_at > $3
          RETURNING challenge, user_id`,
        [id, kind, now],
      );
      return rows[0] ? { challenge: rows[0].challenge, userId: rows[0].user_id } : null;
    },

    // --- limits
    /** Counts one hit in the current fixed window. */
    async hit(
      kind: string,
      value: string,
      max: number,
      windowSec: number,
    ): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
      const now = c.now();
      const w = windowSec * 1000;
      const start = Math.floor(now / w) * w;
      const key = hmac(c.secret, "limit", kind, value);
      const { rows } = await db.query<{ hits: number }>(
        `INSERT INTO app_auth_limits (key, window_start, hits) VALUES ($1, $2, 1)
         ON CONFLICT (key, window_start) DO UPDATE SET hits = app_auth_limits.hits + 1 RETURNING hits`,
        [key, iso(start)],
      );
      if (Math.random() < 0.01)
        void db
          .query("DELETE FROM app_auth_limits WHERE window_start < $1", [iso(now - 2 * 24 * 3600 * 1000)])
          .catch(() => {});
      return Number(rows[0]?.hits ?? 0) <= max
        ? { ok: true }
        : { ok: false, retryAfter: Math.ceil((start + w - now) / 1000) };
    },

    /** The current window's count, without counting a hit. */
    async peek(kind: string, value: string, windowSec: number): Promise<{ hits: number; retryAfter: number }> {
      const now = c.now();
      const w = windowSec * 1000;
      const start = Math.floor(now / w) * w;
      const { rows } = await db.query<{ hits: number }>(
        "SELECT hits FROM app_auth_limits WHERE key = $1 AND window_start = $2",
        [hmac(c.secret, "limit", kind, value), iso(start)],
      );
      return { hits: Number(rows[0]?.hits ?? 0), retryAfter: Math.ceil((start + w - now) / 1000) };
    },

    // --- retention
    /**
     * Deletes what has no further use: codes and challenges a day past expiry (codes for addresses without an account
     * included), sessions a day past expiry or revocation, limit windows older than two days, audit rows past
     * `auditRetentionMs`. Users and passkeys are never purged.
     */
    async purge(auditRetentionMs: number): Promise<PurgeCounts> {
      const now = c.now();
      const day = iso(now - 24 * 3600 * 1000);
      const del = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rowCount ?? 0;
      return {
        codes: await del("DELETE FROM app_auth_codes WHERE expires_at < $1", [day]),
        challenges: await del("DELETE FROM app_auth_challenges WHERE expires_at < $1", [day]),
        sessions: await del("DELETE FROM app_auth_sessions WHERE expires_at < $1 OR revoked_at < $1", [day]),
        limits: await del("DELETE FROM app_auth_limits WHERE window_start < $1", [iso(now - 2 * 24 * 3600 * 1000)]),
        audit: await del("DELETE FROM app_auth_audit WHERE at < $1", [iso(now - auditRetentionMs)]),
      };
    },

    // --- audit
    async audit(event: string, outcome: string, userId?: string | null): Promise<void> {
      try {
        await db.query("INSERT INTO app_auth_audit (event, user_id, outcome, at) VALUES ($1, $2, $3, $4)", [
          event,
          userId ?? null,
          outcome,
          iso(c.now()),
        ]);
      } catch (err) {
        c.log.error("app_auth.audit_failed", { event, error: (err as Error).name });
      }
    },
  };
}

export type Store = ReturnType<typeof createStore>;

export interface PurgeCounts {
  codes: number;
  challenges: number;
  sessions: number;
  limits: number;
  audit: number;
}

function toPasskey(r: Record<string, unknown>): PasskeyRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    credentialId: String(r.credential_id),
    publicKey: new Uint8Array(r.public_key as Buffer),
    counter: Number(r.counter),
    transports: (r.transports as string[] | null) ?? [],
    deviceType: String(r.device_type),
    backedUp: Boolean(r.backed_up),
    name: String(r.name),
    createdAt: ts(r.created_at),
    lastUsedAt: r.last_used_at === null ? null : ts(r.last_used_at),
  };
}
