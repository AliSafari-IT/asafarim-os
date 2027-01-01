/**
 * Knowledge's own migrations, in order (the SQL pattern of apps/flow). Each runs once, recorded in
 * `knowledge_migrations`, all under one advisory lock so two instances starting at once can't run them
 * twice. Never edit one that has shipped: add the next. A migration may also run `after` (TypeScript, in the same
 * transaction, after its SQL) when the data it needs is built in code, like the search projection.
 */
import { OUTBOX_SQL } from "@asafarim/app-sdk/events";
import { seedLearningPaths } from "./path-seed";
import { refreshSearchDocument } from "./search-index";

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Index every article that was already public before search existed (#357), from its published revision. */
export async function backfillSearch(client: Queryable): Promise<void> {
  const { rows } = await client.query(
    "SELECT id FROM content_items WHERE published_revision_id IS NOT NULL ORDER BY id FOR UPDATE",
  );
  for (const r of rows)
    await refreshSearchDocument(client as Parameters<typeof refreshSearchDocument>[0], String(r.id));
}

export const MIGRATIONS: readonly {
  version: number;
  name: string;
  sql: string;
  after?: (client: Queryable) => Promise<void>;
}[] = [
  {
    version: 1,
    name: "content items, immutable revisions and the audit log (Phase 0)",
    sql: `
-- One article (later: doc entry, video). Who owns it, its public address and two pointers: the draft
-- head (the newest saved revision) and the published revision (NULL = nothing public).
CREATE TABLE content_items (
  id                    text PRIMARY KEY,
  kind                  text NOT NULL DEFAULT 'article' CHECK (kind IN ('article')),
  owner_subject         text NOT NULL,
  slug                  text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(slug) <= 96),
  language              text NOT NULL DEFAULT 'en' CHECK (language ~ '^[a-z]{2}$'),
  draft_revision_id     text,
  published_revision_id text,
  published_at          timestamptz,
  withdrawn_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX content_items_owner ON content_items (owner_subject, updated_at DESC);
CREATE INDEX content_items_published ON content_items (published_at DESC) WHERE published_revision_id IS NOT NULL;

-- Immutable: a save is a new revision. A published page is always exactly one of these.
CREATE TABLE content_revisions (
  id         text PRIMARY KEY,
  item_id    text NOT NULL REFERENCES content_items (id),
  number     integer NOT NULL CHECK (number >= 1),
  format     text NOT NULL DEFAULT 'markdown' CHECK (format IN ('markdown')),
  title      text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  summary    text NOT NULL DEFAULT '' CHECK (length(summary) <= 500),
  body       text NOT NULL DEFAULT '' CHECK (length(body) <= 200000),
  author     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (item_id, number),
  -- So an item's pointers can only ever name one of its own revisions (the composite FKs below).
  UNIQUE (item_id, id)
);
CREATE FUNCTION knowledge_revisions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'content_revisions are immutable: save a new revision';
END $$;
CREATE TRIGGER content_revisions_immutable BEFORE UPDATE OR DELETE ON content_revisions
  FOR EACH ROW EXECUTE FUNCTION knowledge_revisions_immutable();

ALTER TABLE content_items
  ADD CONSTRAINT content_items_draft_fk FOREIGN KEY (id, draft_revision_id)
    REFERENCES content_revisions (item_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT content_items_published_fk FOREIGN KEY (id, published_revision_id)
    REFERENCES content_revisions (item_id, id),
  -- Published and withdrawn are exclusive states of the public pointer.
  ADD CONSTRAINT content_items_publication CHECK (
    (published_revision_id IS NULL OR (published_at IS NOT NULL AND withdrawn_at IS NULL))
  );

-- Who did what to which item: identifiers only, never a draft's text.
CREATE TABLE audit_events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor       text NOT NULL,
  action      text NOT NULL CHECK (action IN ('content.created', 'content.saved', 'content.published', 'content.withdrawn')),
  item_id     text NOT NULL REFERENCES content_items (id),
  revision_id text
);
CREATE INDEX audit_events_item ON audit_events (item_id, at);`,
  },
  {
    version: 2,
    name: "structured revisions: Tiptap JSON documents next to Phase 0 Markdown (#356)",
    sql: `
-- A revision is either Phase 0 Markdown (body) or a validated Tiptap document (doc, with its schema version; body is
-- then the document's plain text, for search and summaries). Existing rows stay Markdown.
ALTER TABLE content_revisions DROP CONSTRAINT content_revisions_format_check;
ALTER TABLE content_revisions
  ADD COLUMN doc jsonb,
  ADD COLUMN schema_version integer,
  ADD CONSTRAINT content_revisions_format_check CHECK (format IN ('markdown', 'tiptap')),
  ADD CONSTRAINT content_revisions_doc_matches_format CHECK (
    (format = 'tiptap' AND doc IS NOT NULL AND schema_version IS NOT NULL AND jsonb_typeof(doc) = 'object')
    OR (format = 'markdown' AND doc IS NULL AND schema_version IS NULL)
  );`,
  },
  {
    version: 3,
    name: "AI writing assistance: token budgets and a job log without prompts or answers (#360)",
    sql: `
-- Tokens reserved and used per calendar month (UTC), for the whole publication (subject '*') and per author.
-- A request reserves its worst case first (in one transaction with the cap check), then settles to what it used.
CREATE TABLE ai_usage (
  month    text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  subject  text NOT NULL,
  reserved bigint NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  used     bigint NOT NULL DEFAULT 0 CHECK (used >= 0),
  PRIMARY KEY (month, subject)
);

-- One row per AI request: who, what, on which article and revision, the outcome and the tokens. Never the prompt,
-- the selected text or the answer.
CREATE TABLE ai_jobs (
  id               text PRIMARY KEY,
  actor            text NOT NULL,
  operation        text NOT NULL CHECK (operation IN ('outline', 'improve', 'summary', 'mermaid')),
  item_id          text NOT NULL REFERENCES content_items (id),
  base_revision_id text NOT NULL,
  status           text NOT NULL CHECK (status IN ('succeeded', 'failed', 'refused', 'over_budget')),
  error_code       text,
  model            text,
  input_tokens     integer NOT NULL DEFAULT 0,
  output_tokens    integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_jobs_actor ON ai_jobs (actor, created_at DESC);`,
  },
  {
    version: 4,
    name: "durable AI token reservations",
    sql: `
CREATE TABLE ai_reservations (
  id uuid PRIMARY KEY,
  month text NOT NULL,
  subject text NOT NULL,
  tokens bigint NOT NULL CHECK (tokens > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  charged bigint CHECK (charged >= 0),
  FOREIGN KEY (month, subject) REFERENCES ai_usage (month, subject)
);
CREATE INDEX ai_reservations_pending ON ai_reservations (created_at) WHERE charged IS NULL;`,
  },
  {
    version: 5,
    name: "autosaves, slug redirects and slug-change audit (#372)",
    sql: `
-- The editor's unsaved text, one row per article and author, overwritten on every autosave. Never a revision and
-- never public: it keeps work safe between saves and after a conflict. base_revision_id is the revision the editor
-- opened (one of this article's own, by the composite key); an explicit save deletes the row.
CREATE TABLE draft_autosaves (
  item_id          text NOT NULL REFERENCES content_items (id),
  author           text NOT NULL,
  base_revision_id text NOT NULL,
  title            text NOT NULL CHECK (length(title) <= 200),
  summary          text NOT NULL DEFAULT '' CHECK (length(summary) <= 500),
  doc              jsonb NOT NULL CHECK (jsonb_typeof(doc) = 'object'),
  body             text NOT NULL DEFAULT '' CHECK (length(body) <= 200000),
  saved_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, author),
  FOREIGN KEY (item_id, base_revision_id) REFERENCES content_revisions (item_id, id)
);

-- Old public addresses of an article. Each names the article, not another slug, so a redirect always leads to the
-- article's current slug in one hop and can't form a chain or a cycle. An old slug is never any article's current
-- slug (lib/content.ts keeps that inside the transaction that changes or claims a slug).
CREATE TABLE slug_redirects (
  old_slug   text PRIMARY KEY CHECK (old_slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(old_slug) <= 96),
  item_id    text NOT NULL REFERENCES content_items (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX slug_redirects_item ON slug_redirects (item_id);

ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_action_check CHECK (
  action IN ('content.created', 'content.saved', 'content.published', 'content.withdrawn', 'content.slug_changed')
);`,
  },
  {
    version: 6,
    name: "topics, curated tags and the public search projection (#357)",
    sql: `
-- Trigram similarity for misspelled titles and tags. A trusted extension: the database owner may create it.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- A small hierarchy: a topic is top level or the child of a top-level topic (lib/taxonomy.ts keeps it two deep).
CREATE TABLE topics (
  id          text PRIMARY KEY,
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(slug) <= 64),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  parent_id   text REFERENCES topics (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_id IS NULL OR parent_id <> id)
);

-- Curated tags: only an editor creates them; authors pick from them. 'technology' tags are the technology facet.
CREATE TABLE tags (
  id         text PRIMARY KEY,
  slug       text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(slug) <= 64),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  kind       text NOT NULL DEFAULT 'subject' CHECK (kind IN ('subject', 'technology')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tags_name_trgm ON tags USING gin (lower(name) gin_trgm_ops);
-- Other spellings that resolve to a tag (js -> javascript, c-sharp -> csharp). Lower-case, never a tag's own slug.
CREATE TABLE tag_aliases (
  alias  text PRIMARY KEY CHECK (alias = lower(alias) AND length(alias) BETWEEN 1 AND 60),
  tag_id text NOT NULL REFERENCES tags (id) ON DELETE CASCADE
);

-- An article's classification, set in the studio. Public only through the projection below.
ALTER TABLE content_items
  ADD COLUMN topic_id text REFERENCES topics (id),
  ADD COLUMN level text CHECK (level IN ('beginner', 'intermediate', 'advanced'));
CREATE TABLE item_tags (
  item_id text NOT NULL REFERENCES content_items (id),
  tag_id  text NOT NULL REFERENCES tags (id),
  PRIMARY KEY (item_id, tag_id)
);
CREATE INDEX item_tags_tag ON item_tags (tag_id);

-- The public search projection: one row per PUBLISHED article, written in the same transaction that publishes,
-- withdraws, moves or reclassifies it (lib/search-index.ts), deleted on withdrawal. Search reads only this, so a
-- draft or withdrawn article can't appear in results.
CREATE TABLE search_documents (
  item_id      text PRIMARY KEY REFERENCES content_items (id),
  revision_id  text NOT NULL,
  slug         text NOT NULL,
  kind         text NOT NULL,
  language     text NOT NULL,
  topic_id     text REFERENCES topics (id),
  level        text,
  tag_ids      text[] NOT NULL DEFAULT '{}',
  title        text NOT NULL,
  summary      text NOT NULL,
  published_at timestamptz NOT NULL,
  -- Weighted: title A, tags and headings B, summary C, body D. 'simple': no stemming, so identifiers stay whole.
  tsv          tsvector NOT NULL,
  FOREIGN KEY (item_id, revision_id) REFERENCES content_revisions (item_id, id)
);
CREATE INDEX search_documents_tsv ON search_documents USING gin (tsv);
CREATE INDEX search_documents_title_trgm ON search_documents USING gin (lower(title) gin_trgm_ops);
CREATE INDEX search_documents_tags ON search_documents USING gin (tag_ids);
CREATE INDEX search_documents_topic ON search_documents (topic_id, published_at DESC);

-- Identifiers found in the article (useEffect, err_connection_reset, c#), lower-cased, for exact and prefix matches.
CREATE TABLE search_terms (
  item_id text NOT NULL REFERENCES search_documents (item_id) ON DELETE CASCADE,
  term    text NOT NULL,
  PRIMARY KEY (term, item_id)
);
CREATE INDEX search_terms_prefix ON search_terms (term text_pattern_ops);
CREATE INDEX search_terms_item ON search_terms (item_id);

-- The article split at its headings, for snippets that link to the section that matched.
CREATE TABLE search_sections (
  item_id  text NOT NULL REFERENCES search_documents (item_id) ON DELETE CASCADE,
  position integer NOT NULL,
  anchor   text,
  heading  text NOT NULL DEFAULT '',
  body     text NOT NULL,
  tsv      tsvector NOT NULL,
  PRIMARY KEY (item_id, position)
);`,
    after: backfillSearch,
  },
  {
    version: 7,
    name: "courses: immutable revisions of ordered lessons pinned to article revisions (#358)",
    sql: `
-- A course has the same two pointers as an article: the draft head and the published revision (NULL = not public).
-- Its slug is its own namespace (/courses/:slug).
CREATE TABLE courses (
  id                    text PRIMARY KEY,
  owner_subject         text NOT NULL,
  slug                  text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(slug) <= 96),
  draft_revision_id     text,
  published_revision_id text,
  published_at          timestamptz,
  withdrawn_at          timestamptz,
  -- Counts publishes and withdrawals, so a studio form names the publication state it showed and a stale one is
  -- refused even after a publish/withdraw cycle that put the pointers back where they were.
  publication           integer NOT NULL DEFAULT 0 CHECK (publication >= 0),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX courses_owner ON courses (owner_subject, updated_at DESC);
CREATE INDEX courses_published ON courses (published_at DESC) WHERE published_revision_id IS NOT NULL;

-- Immutable, like article revisions: every change to a course (its title, modules, lesson order, a lesson's pin)
-- is a new revision, and a published course is always exactly one of these.
CREATE TABLE course_revisions (
  id         text PRIMARY KEY,
  course_id  text NOT NULL REFERENCES courses (id),
  number     integer NOT NULL CHECK (number >= 1),
  title      text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  summary    text NOT NULL DEFAULT '' CHECK (length(summary) <= 500),
  author     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (course_id, number),
  UNIQUE (course_id, id)
);

CREATE TABLE course_modules (
  revision_id text NOT NULL REFERENCES course_revisions (id),
  position    integer NOT NULL CHECK (position >= 0),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  PRIMARY KEY (revision_id, position)
);

-- A lesson names one article revision (the pin), so a published course never changes when the article gets a new
-- draft or is published again. lesson_id stays the same across a course's revisions: lesson URLs keep working.
CREATE TABLE course_lessons (
  revision_id      text NOT NULL,
  lesson_id        text NOT NULL,
  module_position  integer NOT NULL,
  position         integer NOT NULL CHECK (position >= 0),
  item_id          text NOT NULL,
  item_revision_id text NOT NULL,
  PRIMARY KEY (revision_id, lesson_id),
  UNIQUE (revision_id, module_position, position),
  FOREIGN KEY (revision_id, module_position) REFERENCES course_modules (revision_id, position),
  FOREIGN KEY (item_id, item_revision_id) REFERENCES content_revisions (item_id, id)
);
CREATE INDEX course_lessons_item ON course_lessons (item_id);

CREATE FUNCTION knowledge_course_revisions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'course revisions are immutable: save a new revision';
END $$;
CREATE TRIGGER course_revisions_immutable BEFORE UPDATE OR DELETE ON course_revisions
  FOR EACH ROW EXECUTE FUNCTION knowledge_course_revisions_immutable();
CREATE TRIGGER course_modules_immutable BEFORE UPDATE OR DELETE ON course_modules
  FOR EACH ROW EXECUTE FUNCTION knowledge_course_revisions_immutable();
CREATE TRIGGER course_lessons_immutable BEFORE UPDATE OR DELETE ON course_lessons
  FOR EACH ROW EXECUTE FUNCTION knowledge_course_revisions_immutable();

ALTER TABLE courses
  ADD CONSTRAINT courses_draft_fk FOREIGN KEY (id, draft_revision_id)
    REFERENCES course_revisions (course_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT courses_published_fk FOREIGN KEY (id, published_revision_id)
    REFERENCES course_revisions (course_id, id),
  ADD CONSTRAINT courses_publication CHECK (
    (published_revision_id IS NULL OR (published_at IS NOT NULL AND withdrawn_at IS NULL))
  );

-- Who did what to which course: identifiers only.
CREATE TABLE course_audit_events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor       text NOT NULL,
  action      text NOT NULL CHECK (action IN ('course.created', 'course.saved', 'course.published', 'course.withdrawn')),
  course_id   text NOT NULL REFERENCES courses (id),
  revision_id text
);
CREATE INDEX course_audit_events_course ON course_audit_events (course_id, at);`,
  },
  {
    version: 8,
    name: "media: uploaded assets with quarantine, and the assets each revision uses (#359)",
    sql: `
-- One uploaded file. Its bytes are in the media store: under uploads/<id> while pending (quarantine: never served),
-- under assets/<id> once the server checked its size and first bytes against the type it claimed. Who may read it is
-- worked out per request (lib/media/assets.ts), never stored: public exactly while a public revision uses it.
CREATE TABLE media_assets (
  id            text PRIMARY KEY,
  owner_subject text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('image', 'file')),
  content_type  text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf')),
  byte_size     bigint NOT NULL CHECK (byte_size > 0 AND byte_size <= 26214400),
  filename      text NOT NULL CHECK (length(filename) BETWEEN 1 AND 200),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'rejected', 'deleting')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  checked_at    timestamptz,
  CHECK ((status = 'pending') = (checked_at IS NULL))
);
CREATE INDEX media_assets_owner ON media_assets (owner_subject, created_at DESC);
CREATE INDEX media_assets_pending ON media_assets (created_at) WHERE status <> 'ready';

-- The assets a revision uses, written with the revision and as immutable. An asset in use can't be deleted.
CREATE TABLE content_revision_media (
  revision_id text NOT NULL REFERENCES content_revisions (id),
  asset_id    text NOT NULL REFERENCES media_assets (id),
  PRIMARY KEY (revision_id, asset_id)
);
CREATE INDEX content_revision_media_asset ON content_revision_media (asset_id);
CREATE TRIGGER content_revision_media_immutable BEFORE UPDATE OR DELETE ON content_revision_media
  FOR EACH ROW EXECUTE FUNCTION knowledge_revisions_immutable();

CREATE TABLE media_audit_events (
  id       bigserial PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  actor    text NOT NULL,
  action   text NOT NULL CHECK (action IN ('media.requested', 'media.accepted', 'media.rejected', 'media.deleted')),
  asset_id text NOT NULL
);
CREATE INDEX media_audit_events_asset ON media_audit_events (asset_id, at);`,
  },
  {
    version: 9,
    name: "deleting a never-published draft: a narrow delete path, and logs that outlive the article",
    sql: `
-- Revisions are immutable (a save is a new revision), and stay so: this is the one exception. A DELETE of a
-- revision (or of the media links written with it) is allowed only when
--   1. the transaction has named the article: set_config('knowledge.deleting_draft', <item id>, true), which lasts
--      for that transaction only, and
--   2. that article has never been published: no public revision and not withdrawn (a withdrawn article was public).
-- The trigger checks (2) itself, so a caller that sets the name for a published article still gets the refusal.
-- Anything else, including every UPDATE, is refused exactly as before.
CREATE OR REPLACE FUNCTION knowledge_revisions_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  item text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'content_revisions' THEN
      item := OLD.item_id;
    ELSE
      SELECT r.item_id INTO item FROM content_revisions r WHERE r.id = OLD.revision_id;
    END IF;
    IF item IS NOT NULL
       AND item = current_setting('knowledge.deleting_draft', true)
       AND EXISTS (
         SELECT 1 FROM content_items i
         WHERE i.id = item AND i.published_revision_id IS NULL AND i.withdrawn_at IS NULL
       )
    THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'content_revisions are immutable: save a new revision';
END $fn$;

-- The audit log and the AI job log record who did what to which article (identifiers and token counts, never any
-- text). They must outlive a deleted draft, so they stop being foreign keys to content_items: an id that no longer
-- names an article is exactly what a deleted one leaves behind.
ALTER TABLE audit_events DROP CONSTRAINT audit_events_item_id_fkey;
ALTER TABLE ai_jobs DROP CONSTRAINT ai_jobs_item_id_fkey;
ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_action_check CHECK (
  action IN ('content.created', 'content.saved', 'content.published', 'content.withdrawn', 'content.slug_changed', 'content.deleted')
);`,
  },
  {
    version: 10,
    name: "authors: the display name each author's sign-in presented, for bylines",
    sql: `
-- One row per author: the name their own sign-in presented, refreshed whenever they use the studio (lib/authors.ts).
-- It is public (a byline), so it holds a name only: never an email address, and the code refuses anything that
-- looks like one. An article without a row here shows the site's name as its byline until its author next signs in.
CREATE TABLE authors (
  subject      text PRIMARY KEY,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  updated_at   timestamptz NOT NULL DEFAULT now()
);`,
  },
  {
    version: 11,
    name: "analytics: daily counts with no personal data (page views, shares, feed fetches, searches)",
    sql: `
-- Privacy by construction: one row per day, kind, page and label, holding a number. There is no column for an IP
-- address, a browser, a cookie, a session or a user, so a row cannot hold one (test/analytics.integration.test.ts
-- fails if a column is added). 'dim' is the one small label that goes with a kind: the referring site's name for a
-- view, the share button for a share, the feed reader's name for a feed fetch, empty for a search (whose key is
-- the cleaned search term). Rows are deleted after a retention period (lib/analytics/store.ts).
CREATE TABLE analytics_daily (
  day   date   NOT NULL,
  kind  text   NOT NULL CHECK (kind IN ('view', 'share', 'feed', 'search')),
  key   text   NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  dim   text   NOT NULL DEFAULT '' CHECK (length(dim) <= 100),
  count bigint NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (day, kind, key, dim)
);
CREATE INDEX analytics_daily_kind_key ON analytics_daily (kind, key, day);`,
  },
  {
    version: 12,
    name: "engagement: like and comment counts for lessons, modules and courses",
    sql: `
-- The likes and comments themselves are @asafarim/engagement's own tables (engagement_likes, engagement_comments),
-- migrated by migrateEngagement in lib/db.ts. These are Knowledge's rolled-up counts of them (lib/engagement-rollups.ts):
-- a lesson's under ('lesson', lesson_id), a module's under ('module', '<course id>:<module position>'), because
-- course revisions, modules and lessons are immutable rows; a course's on the (mutable) course itself.
CREATE TABLE engagement_rollups (
  entity_type    text    NOT NULL CHECK (entity_type IN ('lesson', 'module')),
  entity_id      text    NOT NULL CHECK (length(entity_id) BETWEEN 1 AND 200),
  likes_count    integer NOT NULL DEFAULT 0 CHECK (likes_count >= 0),
  comments_count integer NOT NULL DEFAULT 0 CHECK (comments_count >= 0),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, entity_id)
);
ALTER TABLE courses
  ADD COLUMN likes_count    integer NOT NULL DEFAULT 0 CHECK (likes_count >= 0),
  ADD COLUMN comments_count integer NOT NULL DEFAULT 0 CHECK (comments_count >= 0);`,
  },
  {
    version: 13,
    name: "events: the outbox (knowledge.comment.created.v1), sent to the bus by the relay",
    // The platform's outbox DDL (@asafarim/events), unchanged: CREATE … IF NOT EXISTS, so it is safe to run once here.
    sql: OUTBOX_SQL,
  },
  {
    version: 14,
    name: "share engagement across all appearances of an article",
    sql: `
ALTER TABLE engagement_rollups DROP CONSTRAINT engagement_rollups_entity_type_check;
DELETE FROM engagement_rollups;
ALTER TABLE engagement_rollups ADD CHECK (entity_type = 'article');
ALTER TABLE courses DROP COLUMN likes_count, DROP COLUMN comments_count;
-- Fresh installations create the engagement package tables after Knowledge migrations.
DO $$ BEGIN
  IF to_regclass('engagement_likes') IS NULL THEN RETURN; END IF;
  LOCK TABLE engagement_likes, engagement_comments IN SHARE ROW EXCLUSIVE MODE;
  CREATE TEMP TABLE lesson_articles ON COMMIT DROP AS SELECT DISTINCT lesson_id, item_id FROM course_lessons;
  CREATE UNIQUE INDEX ON lesson_articles(lesson_id);
  WITH ranked AS (
    SELECT e.id,row_number() OVER (PARTITION BY a.item_id,e.user_id,e.visitor_hash ORDER BY e.created_at,e.id) AS n
    FROM engagement_likes e JOIN lesson_articles a ON a.lesson_id=e.entity_id WHERE e.entity_type='lesson'
  ) DELETE FROM engagement_likes WHERE id IN (SELECT id FROM ranked WHERE n>1);
  UPDATE engagement_likes e SET entity_type='article',entity_id=a.item_id FROM lesson_articles a
    WHERE e.entity_type='lesson' AND e.entity_id=a.lesson_id;
  -- Move parents first so the reply integrity trigger always finds the canonical thread.
  UPDATE engagement_comments e SET entity_type='article',entity_id=a.item_id FROM lesson_articles a
    WHERE e.entity_type='lesson' AND e.entity_id=a.lesson_id AND e.parent_id IS NULL;
  UPDATE engagement_comments e SET entity_type='article',entity_id=a.item_id FROM lesson_articles a
    WHERE e.entity_type='lesson' AND e.entity_id=a.lesson_id AND e.parent_id IS NOT NULL;
  IF EXISTS (SELECT 1 FROM engagement_likes WHERE entity_type='lesson') OR
     EXISTS (SELECT 1 FROM engagement_comments WHERE entity_type='lesson') THEN
    RAISE EXCEPTION 'Cannot identify the article for a legacy lesson thread';
  END IF;
  INSERT INTO engagement_rollups(entity_type,entity_id,likes_count,comments_count)
    SELECT 'article',entity_id,sum(likes),sum(comments) FROM (
      SELECT entity_id,count(*) AS likes,0 AS comments FROM engagement_likes WHERE entity_type='article' GROUP BY entity_id
      UNION ALL SELECT entity_id,0,count(*) FROM engagement_comments WHERE entity_type='article' AND status='visible' GROUP BY entity_id
    ) counts GROUP BY entity_id;
END $$;`,
  },
  {
    version: 15,
    name: "study cards: a course revision's flip cards, in order",
    sql: `
-- A course's study cards belong to its revisions like its modules and lessons: adding, editing or reordering a card
-- writes a new course revision, and guests see the cards of the published revision only. card_id stays the same
-- across revisions, so a learner's "known" marks (kept in their browser) survive an edit elsewhere in the course.
CREATE TABLE course_cards (
  revision_id text NOT NULL REFERENCES course_revisions (id),
  card_id     text NOT NULL,
  position    integer NOT NULL CHECK (position >= 0),
  front       text NOT NULL CHECK (length(front) BETWEEN 1 AND 300),
  back        text NOT NULL CHECK (length(back) BETWEEN 1 AND 1000),
  PRIMARY KEY (revision_id, card_id),
  UNIQUE (revision_id, position)
);
CREATE TRIGGER course_cards_immutable BEFORE UPDATE OR DELETE ON course_cards
  FOR EACH ROW EXECUTE FUNCTION knowledge_course_revisions_immutable();`,
  },
  {
    version: 16,
    name: "course cover image: an optional https image and its alt text on each course revision",
    sql: `
-- The course page's cover image: an https address on another site (like an article's image without an upload), and
-- its alt text. Part of the revision, so a new cover reaches guests on publish. '' = no cover.
ALTER TABLE course_revisions
  ADD COLUMN cover_url text NOT NULL DEFAULT '' CHECK (length(cover_url) <= 2048),
  ADD COLUMN cover_alt text NOT NULL DEFAULT '' CHECK (length(cover_alt) <= 200);`,
  },
  {
    version: 17,
    name: "course cover as SVG code: pasted SVG, checked like an article's, as an alternative to an image address",
    sql: `
-- SVG code an author pasted (lib/media/validate.ts checkSvg: one well-formed <svg>, no script, event handler, foreign
-- HTML or entity declaration), shown only as a data: URL in an <img>. At most one of cover_url and cover_svg is set.
ALTER TABLE course_revisions
  ADD COLUMN cover_svg text NOT NULL DEFAULT '' CHECK (length(cover_svg) <= 100000),
  ADD CONSTRAINT course_revisions_one_cover CHECK (cover_url = '' OR cover_svg = '');`,
  },
  {
    version: 18,
    name: "course assessments: a question bank per course, learners' attempts (graded server-side) and AI generation",
    sql: `
-- A course's assessment (lib/assessments.ts). Unlike study cards it is not part of the course revisions: its questions
-- are edited in place (create, edit, delete), and every attempt keeps its own copy of the questions it asked, so an
-- edit never changes a learner's past result. Learners see it while the course is published and it is open.
CREATE TABLE assessments (
  course_id             text PRIMARY KEY REFERENCES courses (id),
  status                text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open')),
  questions_per_attempt integer NOT NULL DEFAULT 10 CHECK (questions_per_attempt BETWEEN 3 AND 30),
  pass_percent          integer NOT NULL DEFAULT 70 CHECK (pass_percent BETWEEN 1 AND 100),
  -- Bumped by every change to the settings or the questions: a form names the version it showed (stale = refused).
  version               integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- One question. options: [{"id", "text", "correct"}], 2 to 6 of them; 'single' has exactly one correct option,
-- 'multiple' at least one. lesson_id is the course lesson it tests (stable across course revisions), or NULL.
-- The optional picture is an https address, SVG code (checked like a course cover) or an uploaded image: at most one.
CREATE TABLE assessment_questions (
  id             text PRIMARY KEY,
  course_id      text NOT NULL REFERENCES assessments (course_id),
  position       integer NOT NULL CHECK (position >= 0),
  kind           text NOT NULL CHECK (kind IN ('single', 'multiple')),
  prompt         text NOT NULL CHECK (length(prompt) BETWEEN 1 AND 1000),
  options        jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) BETWEEN 2 AND 6),
  explanation    text NOT NULL DEFAULT '' CHECK (length(explanation) <= 2000),
  lesson_id      text CHECK (length(lesson_id) <= 100),
  difficulty     text NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy', 'medium', 'hard')),
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active')),
  source         text NOT NULL DEFAULT 'author' CHECK (source IN ('author', 'ai')),
  image_url      text NOT NULL DEFAULT '' CHECK (length(image_url) <= 2048),
  image_svg      text NOT NULL DEFAULT '' CHECK (length(image_svg) <= 100000),
  image_asset_id text REFERENCES media_assets (id),
  image_alt      text NOT NULL DEFAULT '' CHECK (length(image_alt) <= 200),
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assessment_questions_one_image CHECK (
    (image_url <> '')::int + (image_svg <> '')::int + (image_asset_id IS NOT NULL)::int <= 1
  )
);
CREATE INDEX assessment_questions_course ON assessment_questions (course_id, position);
CREATE INDEX assessment_questions_asset ON assessment_questions (image_asset_id) WHERE image_asset_id IS NOT NULL;

-- One learner's attempt. questions is the copy asked, with the answers (graded on the server, never sent before
-- submitting); answers maps question id -> chosen option ids. A learner has at most one unsubmitted attempt per
-- course, and may start the next one only RETAKE_DAYS after submitting (lib/assessments.ts).
CREATE TABLE assessment_attempts (
  id           text PRIMARY KEY,
  course_id    text NOT NULL REFERENCES courses (id),
  subject      text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  deadline     timestamptz NOT NULL,
  submitted_at timestamptz,
  questions    jsonb NOT NULL,
  answers      jsonb,
  points       numeric(6, 2),
  correct      integer,
  total        integer NOT NULL CHECK (total BETWEEN 1 AND 30),
  score        integer CHECK (score BETWEEN 0 AND 100),
  pass_percent integer NOT NULL,
  expired      boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX assessment_attempts_one_open ON assessment_attempts (course_id, subject) WHERE submitted_at IS NULL;
CREATE INDEX assessment_attempts_learner ON assessment_attempts (subject, course_id, started_at DESC);
CREATE INDEX assessment_attempts_course ON assessment_attempts (course_id, submitted_at) WHERE submitted_at IS NOT NULL;

CREATE TABLE assessment_audit_events (
  id          bigserial PRIMARY KEY,
  actor       text NOT NULL,
  action      text NOT NULL,
  course_id   text NOT NULL,
  question_id text,
  detail      text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- The AI log also records assessment generation, against the course (item_id is a course id then).
ALTER TABLE ai_jobs DROP CONSTRAINT ai_jobs_operation_check;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_operation_check
  CHECK (operation IN ('outline', 'improve', 'summary', 'mermaid', 'assessment'));`,
  },
  {
    version: 19,
    name: "learning: lesson progress, card reviews and goals per account, and learning paths",
    sql: `
-- One row per learner and lesson. Opening a lesson only records where the learner is (last_opened_at); completed_at is
-- set by an explicit "Mark complete" and by nothing else. course_id and lesson_id are stable across course revisions.
-- subject is the account's id: it is never shown to anyone, and only that account's own rows are ever read for it.
CREATE TABLE lesson_progress (
  subject        text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  course_id      text NOT NULL REFERENCES courses (id),
  lesson_id      text NOT NULL CHECK (length(lesson_id) BETWEEN 1 AND 100),
  last_opened_at timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,
  PRIMARY KEY (subject, course_id, lesson_id)
);
CREATE INDEX lesson_progress_completed ON lesson_progress (subject, completed_at) WHERE completed_at IS NOT NULL;

-- A learner's study cards: how often in a row it was known (box) and the day it is due again (lib/learning-core.ts).
CREATE TABLE card_reviews (
  subject     text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  course_id   text NOT NULL REFERENCES courses (id),
  card_id     text NOT NULL CHECK (length(card_id) BETWEEN 1 AND 100),
  box         integer NOT NULL DEFAULT 0 CHECK (box BETWEEN 0 AND 5),
  known       boolean NOT NULL,
  due_on      date NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subject, course_id, card_id)
);

-- The days a learner studied (a lesson completed, a card reviewed, an assessment submitted), in their own time zone.
CREATE TABLE study_days (
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  day     date NOT NULL,
  PRIMARY KEY (subject, day)
);

CREATE TABLE learner_settings (
  subject     text PRIMARY KEY CHECK (length(subject) BETWEEN 1 AND 255),
  -- Lessons to complete a week; NULL = the learner hasn't chosen a goal.
  weekly_goal integer CHECK (weekly_goal BETWEEN 1 AND 20),
  timezone    text NOT NULL DEFAULT 'UTC' CHECK (length(timezone) BETWEEN 1 AND 64)
);

-- Suggested sequences of courses, edited in the Studio. Guests see a published path with at least one public course.
CREATE TABLE learning_paths (
  id            text PRIMARY KEY,
  slug          text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(slug) <= 96),
  title         text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  outcome       text NOT NULL CHECK (length(outcome) BETWEEN 1 AND 500),
  prerequisites text NOT NULL DEFAULT '' CHECK (length(prerequisites) <= 300),
  level         text NOT NULL CHECK (level IN ('beginner', 'intermediate', 'advanced')),
  kind          text NOT NULL DEFAULT 'guided' CHECK (kind IN ('guided', 'project')),
  position      integer NOT NULL DEFAULT 0,
  published     boolean NOT NULL DEFAULT false,
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE learning_path_courses (
  path_id   text NOT NULL REFERENCES learning_paths (id) ON DELETE CASCADE,
  course_id text NOT NULL REFERENCES courses (id),
  position  integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (path_id, course_id),
  UNIQUE (path_id, position)
);`,
    after: seedLearningPaths,
  },
  {
    version: 20,
    name: "public usernames, opt-in per course ranking, and which edition of an assessment an attempt answered",
    sql: `
-- The name a learner chose to be shown under in rankings: never made for them, never derived from an email address or
-- an account. No row = no public name, and then the person is in no ranking, count or chart at all.
CREATE TABLE learner_profiles (
  subject    text PRIMARY KEY CHECK (length(subject) BETWEEN 1 AND 255),
  username   text NOT NULL CHECK (username ~ '^[A-Za-z0-9_]{3,24}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX learner_profiles_username ON learner_profiles (lower(username));

-- Consent to one course's public ranking. Off by default: only the learner's own click adds a row. It hangs on the
-- profile, so removing the username withdraws every consent with it.
CREATE TABLE board_optins (
  course_id  text NOT NULL REFERENCES courses (id),
  subject    text NOT NULL REFERENCES learner_profiles (subject) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (course_id, subject)
);

-- What makes two scores comparable: a fingerprint of the questions that can be asked now and how many are. (The
-- assessment's version is a lock for the studio's forms and moves on every save, so it can't be used for this.)
CREATE FUNCTION knowledge_assessment_edition(course text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(a.questions_per_attempt::text || ':' || coalesce((
    SELECT string_agg(md5(jsonb_build_array(q.id, q.kind, q.prompt, q.options, q.image_url, q.image_svg, q.image_asset_id)::text),
                      ',' ORDER BY q.id COLLATE "C")
    FROM assessment_questions q
    WHERE q.course_id = a.course_id AND q.status = 'active'
      AND (q.lesson_id IS NULL OR EXISTS (
        SELECT 1 FROM courses c JOIN course_lessons l ON l.revision_id = c.published_revision_id
          JOIN content_items i ON i.id = l.item_id AND i.published_revision_id IS NOT NULL
        WHERE c.id = a.course_id AND l.lesson_id = q.lesson_id))
  ), ''))
  FROM assessments a WHERE a.course_id = course
$$;

-- NULL = an attempt from before this column whose edition isn't known: it keeps its result and is in no ranking.
ALTER TABLE assessment_attempts ADD COLUMN edition text;
UPDATE assessment_attempts t SET edition = knowledge_assessment_edition(t.course_id)
  FROM assessments a WHERE a.course_id = t.course_id AND t.started_at >= a.updated_at
    -- A lesson withdrawn since takes its questions with it, without touching the assessment.
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(t.questions) asked WHERE NOT EXISTS (
        SELECT 1 FROM assessment_questions q WHERE q.id = asked->>'id' AND q.status = 'active'
          AND (q.lesson_id IS NULL OR EXISTS (
            SELECT 1 FROM courses c JOIN course_lessons l ON l.revision_id = c.published_revision_id
              JOIN content_items i ON i.id = l.item_id AND i.published_revision_id IS NOT NULL
            WHERE c.id = a.course_id AND l.lesson_id = q.lesson_id))));`,
  },
  {
    version: 21,
    name: "classes: an instructor's roster for one course, and its members' own consent to the class ranking",
    sql: `
-- A class belongs to one course and is run by whoever manages that course. Learners ask to join with its code (random,
-- replaceable); nobody is in it before the instructor approves them, and nothing is ever inferred from an address.
CREATE TABLE classes (
  id          text PRIMARY KEY,
  course_id   text NOT NULL REFERENCES courses (id),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  join_code   text NOT NULL UNIQUE CHECK (join_code ~ '^[A-Z2-9]{10}$'),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE INDEX classes_course ON classes (course_id, created_at DESC);

-- id names a membership in the instructor's forms, so an account's id never reaches a page.
CREATE TABLE class_members (
  id           text PRIMARY KEY,
  class_id     text NOT NULL REFERENCES classes (id),
  subject      text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'removed')),
  -- The member's own consent to this class's ranking; separate from the public one (board_optins) and off by default.
  on_board     boolean NOT NULL DEFAULT false,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz,
  decided_by   text,
  UNIQUE (class_id, subject),
  CHECK (NOT on_board OR status = 'active')
);
CREATE INDEX class_members_subject ON class_members (subject);`,
  },
  {
    version: 22,
    name: "avatars beside usernames",
    sql: `
-- "<picture>-<colour>" from the set in lib/avatars.ts, NULL for the username's first letter. On the profile, so it goes
-- with the username. Never an address or an upload.
ALTER TABLE learner_profiles ADD COLUMN avatar text CHECK (avatar ~ '^[a-z]{2,16}-[a-z]{2,16}$');`,
  },
  {
    version: 23,
    name: "authors choose the name on their articles",
    sql: `
-- True when the author typed the name at /account, so the name a later sign-in presents doesn't replace it
-- (lib/authors.ts). Separate from learner_profiles on purpose: an author name must not reveal a learner's username.
ALTER TABLE authors ADD COLUMN chosen boolean NOT NULL DEFAULT false;`,
  },
];

/** Apply every migration not yet recorded, in one transaction under the advisory lock. Returns the versions applied. */
export async function migrate(client: Queryable): Promise<number[]> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('knowledge.migrations'))");
    await client.query(
      "CREATE TABLE IF NOT EXISTS knowledge_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set(
      (await client.query("SELECT version FROM knowledge_migrations")).rows.map((r) => r.version as number),
    );
    const applied: number[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await client.query(m.sql);
      await m.after?.(client);
      await client.query("INSERT INTO knowledge_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
      applied.push(m.version);
    }
    await client.query("COMMIT");
    return applied;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}
