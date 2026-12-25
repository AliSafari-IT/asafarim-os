/**
 * The package's own tables, in the consuming app's own database (one schema per app; nothing is shared between
 * apps), tracked in `email_tpl_migrations`. Run `migrate(pool)` from the app's migrator before the app starts. One
 * transaction holding an advisory lock, so two migrators can't race.
 *
 *   await migrate(pool);                        // tables in `public`
 *   await migrate(pool, { schema: "messaging" }); // or in a schema of the app's own
 */
import type { MigrationPool } from "./store.ts";
import { qualify } from "./store.ts";

export type { MigrationClient, MigrationPool } from "./store.ts";

/** Arbitrary, fixed: the advisory lock key of these migrations. */
const LOCK_KEY = 7_140_120_777;

export const MIGRATIONS: readonly { version: number; name: string; sql: (t: (table: string) => string) => string }[] = [
  {
    version: 1,
    name: "images, templates, template texts",
    sql: (t) => `
-- Logo images uploaded in the admin area. The bytes live here (a logo is at most 512 KB), so a mail never links to a
-- picture on another server.
CREATE TABLE ${t("email_tpl_images")} (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  filename     text NOT NULL CHECK (length(filename) BETWEEN 1 AND 120),
  content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/gif')),
  byte_size    integer NOT NULL CHECK (byte_size BETWEEN 1 AND 524288),
  width        integer NOT NULL CHECK (width BETWEEN 16 AND 2000),
  height       integer NOT NULL CHECK (height BETWEEN 16 AND 2000),
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data         bytea NOT NULL,
  archived     boolean NOT NULL DEFAULT false,
  created_by_type text,
  created_by_id   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- the same bytes once in the list; again after the earlier copy was archived
CREATE UNIQUE INDEX email_tpl_images_sha256 ON ${t("email_tpl_images")} (sha256) WHERE NOT archived;

-- One row per template. A system template (category 'system') is one of the app's automatic mails, by its key; any
-- other is written in the admin area.
CREATE TABLE ${t("email_tpl_templates")} (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  system_key    text UNIQUE CHECK (system_key ~ '^[a-z][a-z0-9_]{0,63}$'),
  category      text NOT NULL CHECK (category IN ('system', 'service', 'promotional', 'newsletter')),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  enabled       boolean NOT NULL DEFAULT true,
  archived      boolean NOT NULL DEFAULT false,
  rev           integer NOT NULL DEFAULT 1,
  tone          text NOT NULL DEFAULT 'none'
                CHECK (tone IN ('none', 'info', 'success', 'tip', 'offer', 'warning', 'danger', 'failure')),
  logo_mode     text NOT NULL DEFAULT 'default' CHECK (logo_mode IN ('default', 'custom', 'none')),
  logo_image_id uuid REFERENCES ${t("email_tpl_images")} (id),
  logo_size     integer NOT NULL DEFAULT 48 CHECK (logo_size BETWEEN 24 AND 96),
  updated_by_type text,
  updated_by_id   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((system_key IS NULL) = (category <> 'system')),
  CHECK (NOT (archived AND category = 'system')),
  CHECK ((logo_mode = 'custom') = (logo_image_id IS NOT NULL))
);

-- The words of a template, one row per language. No row for a system template: it is sent with its starter words.
CREATE TABLE ${t("email_tpl_texts")} (
  template_id uuid NOT NULL REFERENCES ${t("email_tpl_templates")} (id) ON DELETE CASCADE,
  locale      text NOT NULL CHECK (locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  subject     text NOT NULL DEFAULT '' CHECK (length(subject) <= 150),
  preheader   text NOT NULL DEFAULT '' CHECK (length(preheader) <= 150),
  heading     text NOT NULL DEFAULT '' CHECK (length(heading) <= 150),
  body        text NOT NULL DEFAULT '' CHECK (length(body) <= 5000),
  button_text text NOT NULL DEFAULT '' CHECK (length(button_text) <= 40),
  button_url  text NOT NULL DEFAULT '' CHECK (length(button_url) <= 500),
  PRIMARY KEY (template_id, locale)
);
`,
  },
];

/** Applies the missing migrations. Returns the versions it applied (empty when up to date). */
export async function migrate(pool: MigrationPool, options: { schema?: string } = {}): Promise<number[]> {
  const t = (table: string) => qualify(options.schema, table);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
    if (options.schema) await client.query(`CREATE SCHEMA IF NOT EXISTS ${qualify(undefined, options.schema)}`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${t("email_tpl_migrations")} (
        version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const { rows } = await client.query<{ version: number }>(`SELECT version FROM ${t("email_tpl_migrations")}`);
    const done = new Set(rows.map((r) => Number(r.version)));
    const applied: number[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await client.query(m.sql(t));
      await client.query(`INSERT INTO ${t("email_tpl_migrations")} (version, name) VALUES ($1, $2)`, [
        m.version,
        m.name,
      ]);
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
