/**
 * Flow's own migrations, in order. Each runs once (recorded in `flow_migrations`), all under one
 * advisory lock so two instances starting at once can't run them twice. Never edit one that has
 * shipped: add the next.
 */
import { INBOX_SQL, OUTBOX_SQL } from "@asafarim/app-sdk/events";

const RUN_STATUSES = "'running', 'waiting', 'succeeded', 'failed', 'skipped', 'rejected', 'cancelled'";
const STEP_STATUSES = "'pending', 'running', 'waiting', 'succeeded', 'failed', 'timed_out', 'skipped'";

export const MIGRATIONS: readonly { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: "workflows, versions, runs, steps, approvals; the outbox and the inbox",
    sql: `
CREATE TABLE workflows (
  id         text PRIMARY KEY,
  key        text NOT NULL UNIQUE,
  name       text NOT NULL,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Immutable: a change to a workflow is a new version. Runs are pinned to the version they started on.
CREATE TABLE workflow_versions (
  id           text PRIMARY KEY,
  workflow_id  text NOT NULL REFERENCES workflows (id),
  version      integer NOT NULL CHECK (version >= 1),
  definition   jsonb NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, version)
);
CREATE FUNCTION flow_workflow_versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'workflow_versions are immutable: publish a new version';
END $$;
CREATE TRIGGER workflow_versions_immutable BEFORE UPDATE ON workflow_versions
  FOR EACH ROW EXECUTE FUNCTION flow_workflow_versions_immutable();

CREATE TABLE workflow_runs (
  id               text PRIMARY KEY,
  version_id       text NOT NULL REFERENCES workflow_versions (id),
  -- A second guard after the inbox: one run per trigger event.
  trigger_event_id text NOT NULL UNIQUE,
  trigger          jsonb NOT NULL,
  status           text NOT NULL CHECK (status IN (${RUN_STATUSES})),
  started_at       timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz,
  error_code       text
);
CREATE INDEX workflow_runs_started ON workflow_runs (started_at DESC);
CREATE INDEX workflow_runs_status ON workflow_runs (status, started_at DESC);
CREATE INDEX workflow_runs_ended ON workflow_runs (ended_at) WHERE ended_at IS NOT NULL;

CREATE TABLE workflow_run_steps (
  id               text PRIMARY KEY,
  -- The order the run reached its steps in.
  seq              bigserial NOT NULL UNIQUE,
  run_id           text NOT NULL REFERENCES workflow_runs (id),
  step_key         text NOT NULL,
  status           text NOT NULL CHECK (status IN (${STEP_STATUSES})),
  request_event_id text,
  outcome_event_id text,
  input            jsonb,
  output           jsonb,
  attempts         integer NOT NULL DEFAULT 0,
  started_at       timestamptz,
  ended_at         timestamptz,
  timeout_at       timestamptz,
  error_code       text,
  error_message    text,
  UNIQUE (run_id, step_key)
);
CREATE INDEX workflow_run_steps_overdue ON workflow_run_steps (timeout_at) WHERE status = 'waiting';

-- Used from PR 4 (the approval step); the table ships now so its migration is in place.
CREATE TABLE approvals (
  id            text PRIMARY KEY,
  run_id        text NOT NULL REFERENCES workflow_runs (id),
  step_id       text NOT NULL REFERENCES workflow_run_steps (id),
  status        text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  assignee_role text NOT NULL,
  deadline      timestamptz,
  decided_by    text,
  decided_at    timestamptz,
  comment       text,
  edited        jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_pending ON approvals (deadline) WHERE status = 'pending';

${OUTBOX_SQL}
${INBOX_SQL}`,
  },
  {
    version: 2,
    name: "approvals: by run, and one pending approval per step",
    sql: `
CREATE INDEX approvals_run ON approvals (run_id, created_at);
-- A step waits on one approval at a time; a retry after expiry opens a new one.
CREATE UNIQUE INDEX approvals_one_pending ON approvals (step_id) WHERE status = 'pending';`,
  },
  {
    version: 3,
    name: "connector_calls, credentials, settings (Flow slice 2: egress)",
    sql: `
-- One row per outbound call (lib/egress): never a header, a body or a query string.
CREATE TABLE connector_calls (
  id          text PRIMARY KEY,
  run_id      text,
  step_id     text,
  connector   text NOT NULL,
  host        text,
  status      integer,
  duration_ms integer NOT NULL,
  error_code  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX connector_calls_run ON connector_calls (run_id, created_at) WHERE run_id IS NOT NULL;
CREATE INDEX connector_calls_created ON connector_calls (created_at);

-- Secrets sealed with AES-256-GCM (lib/credentials/cipher.ts); meta holds only what isn't secret.
CREATE TABLE credentials (
  id           text PRIMARY KEY,
  name         text NOT NULL UNIQUE,
  kind         text NOT NULL CHECK (kind IN ('smtp', 'github-token', 'webhook-secret')),
  ciphertext   bytea NOT NULL,
  iv           bytea NOT NULL,
  key_version  integer NOT NULL CHECK (key_version >= 1),
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   text NOT NULL,
  rotated_at   timestamptz,
  last_used_at timestamptz
);

CREATE TABLE settings (
  key        text PRIMARY KEY CHECK (key IN ('egress_hosts', 'email_recipients', 'paused_all')),
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL
);`,
  },
  {
    version: 4,
    name: "definition v2: drafts, test and dry runs, connector steps",
    sql: `
-- What the builder saved and hasn't published (any JSON: a draft may not validate yet).
ALTER TABLE workflows
  ADD COLUMN draft_definition jsonb,
  ADD COLUMN draft_updated_at timestamptz,
  ADD COLUMN draft_updated_by text;

-- A test run of a draft isn't pinned to a version: it carries the definition it runs.
ALTER TABLE workflow_runs
  ADD COLUMN workflow_id text REFERENCES workflows (id),
  ADD COLUMN draft_definition jsonb,
  ADD COLUMN test boolean NOT NULL DEFAULT false,
  ADD COLUMN dry_run boolean NOT NULL DEFAULT false,
  ALTER COLUMN version_id DROP NOT NULL;
UPDATE workflow_runs r SET workflow_id = v.workflow_id FROM workflow_versions v WHERE v.id = r.version_id;
ALTER TABLE workflow_runs
  ALTER COLUMN workflow_id SET NOT NULL,
  ADD CONSTRAINT workflow_runs_dry_run_is_test CHECK (test OR NOT dry_run),
  ADD CONSTRAINT workflow_runs_pinned CHECK ((version_id IS NULL) = (draft_definition IS NOT NULL)),
  ADD CONSTRAINT workflow_runs_draft_is_test CHECK (version_id IS NOT NULL OR test);
CREATE INDEX workflow_runs_workflow ON workflow_runs (workflow_id, started_at DESC);

-- A connector step: the retries after a retryable failure; due when pending, lease when running.
ALTER TABLE workflow_run_steps ADD COLUMN auto_retries integer NOT NULL DEFAULT 0;
CREATE INDEX workflow_run_steps_due ON workflow_run_steps (timeout_at) WHERE status IN ('pending', 'running');`,
  },
  {
    version: 5,
    name: "email_sends (Flow slice 2: the email connector's rate limits)",
    sql: `
-- One row per email.send step that went out (or is going): 100 a day per workflow, 500 in all.
CREATE TABLE email_sends (
  step_id     text PRIMARY KEY,
  run_id      text NOT NULL,
  workflow_id text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_sends_created ON email_sends (created_at);
CREATE INDEX email_sends_workflow ON email_sends (workflow_id, created_at);`,
  },
  {
    version: 6,
    name: "webhook_hooks: webhook in and the GitHub trigger",
    sql: `
-- POST /hooks/<id> (lib/hooks/): one per workflow. The id is 128 random bits (base64url); the secret is
-- a webhook-secret credential, so deleting that credential deletes the hook with it.
CREATE TABLE webhook_hooks (
  id             text PRIMARY KEY,
  workflow_id    text NOT NULL UNIQUE REFERENCES workflows (id),
  kind           text NOT NULL CHECK (kind IN ('generic', 'github')),
  credential_id  text NOT NULL UNIQUE REFERENCES credentials (id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_called_at timestamptz
);`,
  },
  {
    version: 7,
    name: "drafts generated from an issue with AI (#283): the switch, GitLab tokens, notes, usage",
    sql: `
-- A read-only gitlab.com token (reading an issue to draft from), and the admin switch for AI drafting.
ALTER TABLE credentials DROP CONSTRAINT credentials_kind_check;
ALTER TABLE credentials ADD CONSTRAINT credentials_kind_check
  CHECK (kind IN ('smtp', 'github-token', 'gitlab-token', 'webhook-secret'));
ALTER TABLE settings DROP CONSTRAINT settings_key_check;
ALTER TABLE settings ADD CONSTRAINT settings_key_check
  CHECK (key IN ('egress_hosts', 'email_recipients', 'paused_all', 'ai_generation'));

-- Where a generated draft came from (ids) and the AI's notes on it, shown in the builder until the workflow
-- is published. Never the issue's text or the prompt.
CREATE TABLE generated_drafts (
  workflow_id   text PRIMARY KEY REFERENCES workflows (id) ON DELETE CASCADE,
  source_host   text NOT NULL CHECK (source_host IN ('github', 'gitlab')),
  source_repo   text NOT NULL,
  source_number integer NOT NULL,
  summary       text NOT NULL,
  trigger_note  text NOT NULL,
  notes         jsonb NOT NULL DEFAULT '{}'::jsonb,
  model         text NOT NULL,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- One row per generation attempt that got past the checks: the rate limits, the daily token cap and the
-- provider cool-down read it. Counts and an outcome only.
CREATE TABLE ai_generations (
  id            text PRIMARY KEY,
  subject       text NOT NULL,
  outcome       text NOT NULL,
  model         text,
  input_tokens  integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_generations_subject ON ai_generations (subject, created_at);
CREATE INDEX ai_generations_created ON ai_generations (created_at);`,
  },
  {
    version: 8,
    name: "credentials: bind the settings into the encryption (#307 C1)",
    sql: `
-- 1: sealed with the credential's id alone (every row so far). 2: with its id, kind and settings (meta) too,
-- so a host or port changed in this table makes the secret unreadable instead of sending it elsewhere
-- (lib/credentials/cipher.ts). A version 1 row still opens; it becomes 2 when it is used, or when
-- apps/flow/scripts/rotate-credentials-key.mjs runs. New and rotated credentials are 2.
ALTER TABLE credentials ADD COLUMN aad_version smallint NOT NULL DEFAULT 1 CHECK (aad_version >= 1);`,
  },
  {
    version: 9,
    name: "repo_analyses: architecture diagrams of a repository (#499)",
    sql: `
-- One analysis of a GitHub or GitLab repository at one commit (lib/architecture/): the diagrams as JSON
-- (names and paths from the repository's manifests, never a file's content), the head of its README (only
-- for the optional AI step, never shown) and the AI's behaviour diagrams once asked for. The newest 200 are
-- kept (lib/architecture/store.ts).
CREATE TABLE repo_analyses (
  id           text PRIMARY KEY,
  host         text NOT NULL CHECK (host IN ('github', 'gitlab')),
  repo         text NOT NULL,
  ref          text NOT NULL,
  commit_sha   text NOT NULL,
  private      boolean NOT NULL,
  result       jsonb NOT NULL,
  readme       text NOT NULL DEFAULT '',
  behaviour    jsonb,
  behaviour_at timestamptz,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX repo_analyses_created ON repo_analyses (created_at DESC);
CREATE INDEX repo_analyses_subject ON repo_analyses (created_by, created_at);`,
  },
];

/** Run the migrations not applied yet, in one transaction under an advisory lock. */
export async function migrate(client: {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}): Promise<number[]> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('flow.migrations'))");
    await client.query(
      "CREATE TABLE IF NOT EXISTS flow_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set(
      (await client.query("SELECT version FROM flow_migrations")).rows.map((r) => r.version as number),
    );
    const applied: number[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await client.query(m.sql);
      await client.query("INSERT INTO flow_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
      applied.push(m.version);
    }
    await client.query("COMMIT");
    return applied;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}
