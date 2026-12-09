/**
 * The package's own tables, in the consuming app's database, tracked in `app_auth_migrations`. Run `migrate(pool)` from
 * the app's migrator before the app starts. One transaction holding an advisory lock, so two migrators can't race.
 */
import type { Queryable } from "./config.ts";

export interface MigrationClient extends Queryable {
  release(): void;
}

/** A `pg.Pool`: migrations need one connection for their transaction. */
export interface MigrationPool {
  connect(): Promise<MigrationClient>;
}

/** Arbitrary, fixed: the advisory lock key of these migrations. */
const LOCK_KEY = 7_140_120_501;

export const MIGRATIONS: readonly { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: "users, codes, sessions, passkeys, challenges, limits, audit",
    sql: `
CREATE TABLE app_auth_users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       text NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  created_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);

-- One row per code request. id is the SHA-256 of the pending-cookie token. code_hash is NULL when no code was sent
-- (an unknown address on sign-in), so checking it fails exactly like a wrong code.
CREATE TABLE app_auth_codes (
  id          text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  email       text NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('signin', 'register')),
  code_hash   text,
  attempts    integer NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL
);
CREATE INDEX app_auth_codes_email ON app_auth_codes (email) WHERE consumed_at IS NULL;

CREATE TABLE app_auth_sessions (
  id               text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  user_id          uuid NOT NULL REFERENCES app_auth_users (id) ON DELETE CASCADE,
  method           text NOT NULL CHECK (method IN ('code', 'passkey')),
  created_at       timestamptz NOT NULL,
  authenticated_at timestamptz NOT NULL,
  last_seen_at     timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz
);
CREATE INDEX app_auth_sessions_user ON app_auth_sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE app_auth_passkeys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES app_auth_users (id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  public_key    bytea NOT NULL,
  counter       bigint NOT NULL DEFAULT 0,
  transports    text[] NOT NULL DEFAULT '{}',
  device_type   text NOT NULL DEFAULT 'singleDevice',
  backed_up     boolean NOT NULL DEFAULT false,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  created_at    timestamptz NOT NULL,
  last_used_at  timestamptz
);
CREATE INDEX app_auth_passkeys_user ON app_auth_passkeys (user_id);

CREATE TABLE app_auth_challenges (
  id          text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  kind        text NOT NULL CHECK (kind IN ('passkey_register', 'passkey_login')),
  challenge   text NOT NULL,
  user_id     uuid REFERENCES app_auth_users (id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz
);

-- Fixed-window counters. key is an HMAC (no address or IP in clear).
CREATE TABLE app_auth_limits (
  key          text NOT NULL,
  window_start timestamptz NOT NULL,
  hits         integer NOT NULL,
  PRIMARY KEY (key, window_start)
);

-- What happened, never to whom by address: user id when known, no e-mail, code, IP or credential id.
CREATE TABLE app_auth_audit (
  id      bigserial PRIMARY KEY,
  at      timestamptz NOT NULL DEFAULT now(),
  event   text NOT NULL,
  user_id uuid,
  outcome text NOT NULL
);
CREATE INDEX app_auth_audit_at ON app_auth_audit (at DESC);
`,
  },
  {
    version: 2,
    name: "grants: app-owned roles per user (./grants)",
    sql: `
-- The app's own roles for its own users. Nothing here comes from another service.
CREATE TABLE app_auth_grants (
  user_id    uuid NOT NULL REFERENCES app_auth_users (id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  granted_by text NOT NULL CHECK (length(granted_by) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);
CREATE INDEX app_auth_grants_role ON app_auth_grants (role);
`,
  },
  {
    version: 3,
    name: "passkey-only sign-in: enrolment sessions, passkey checks (0.5.0)",
    sql: `
-- 'enrolment': an e-mail-code session in signIn "passkey" mode, good only for adding a first passkey.
ALTER TABLE app_auth_sessions DROP CONSTRAINT app_auth_sessions_method_check;
ALTER TABLE app_auth_sessions ADD CONSTRAINT app_auth_sessions_method_check
  CHECK (method IN ('code', 'passkey', 'enrolment'));
-- When this session last proved a passkey (its sign-in or a confirm). NULL: never.
ALTER TABLE app_auth_sessions ADD COLUMN passkey_checked_at timestamptz;
UPDATE app_auth_sessions SET passkey_checked_at = authenticated_at WHERE method = 'passkey';
-- 'passkey_confirm': re-checking a passkey of the signed-in user (step-up).
ALTER TABLE app_auth_challenges DROP CONSTRAINT app_auth_challenges_kind_check;
ALTER TABLE app_auth_challenges ADD CONSTRAINT app_auth_challenges_kind_check
  CHECK (kind IN ('passkey_register', 'passkey_login', 'passkey_confirm'));
`,
  },
];

/** Applies the missing migrations. Returns the versions it applied (empty when up to date). */
export async function migrate(pool: MigrationPool): Promise<number[]> {
  const client = await pool.connect();
  const applied: number[] = [];
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS app_auth_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ version: number }>("SELECT version FROM app_auth_migrations");
    const done = new Set(rows.map((r) => Number(r.version)));
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await client.query(m.sql);
      await client.query("INSERT INTO app_auth_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
      applied.push(m.version);
    }
    await client.query("COMMIT");
    return applied;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
