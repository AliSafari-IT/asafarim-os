/**
 * K1 (#481): Knowledge's articles as a portable bundle, and seeding them into an app-auth account. Used by the operator
 * CLI (cli/knowledge-cli.ts). Through Knowledge's own content functions, so revisions, search and tags stay consistent.
 */
import type pg from "pg";
import { permissionsFor } from "./auth-mode";
import { createArticle, publishRevision, saveDraft, withdrawArticle } from "./content";
import type { Doc } from "./doc";
import type { Actor } from "./policy";
import { refreshSearchDocument } from "./search-index";
import { classify, createTag } from "./taxonomy";
import type { DraftInput } from "./validation";

export interface Text {
  title: string;
  summary: string;
  body: string;
  doc: Doc | null;
}

export interface ExportedArticle {
  slug: string;
  language: string;
  level: string | null;
  topic: string | null;
  tags: { name: string; kind: string; slug: string }[];
  state: "published" | "withdrawn" | "draft";
  publishedAt: string | null;
  published: Text | null;
  draft: Text | null;
}

export interface Bundle {
  format: "knowledge-articles";
  version: 1;
  exportedAt: string;
  articles: ExportedArticle[];
}

export class BundleError extends Error {}

const toDraft = (t: Text): DraftInput => ({
  title: t.title,
  summary: t.summary,
  body: t.body,
  ...(t.doc ? { doc: t.doc } : {}),
});

/** Every article, in one read-only transaction. Refuses when revisions use media (the bundle carries no files). */
export async function exportArticles(p: pg.Pool): Promise<Bundle> {
  const c = await p.connect();
  try {
    await c.query("BEGIN READ ONLY");
    const media = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM content_revision_media");
    if ((media.rows[0]?.n ?? 0) > 0)
      throw new BundleError("articles use media; the bundle doesn't carry media files yet");
    const items = await c.query<{
      id: string;
      slug: string;
      language: string;
      level: string | null;
      topic: string | null;
      published_at: Date | null;
      withdrawn_at: Date | null;
      published_revision_id: string | null;
      draft_revision_id: string | null;
    }>(
      `SELECT i.id, i.slug, i.language, i.level, t.slug AS topic, i.published_at, i.withdrawn_at,
              i.published_revision_id, i.draft_revision_id
         FROM content_items i LEFT JOIN topics t ON t.id = i.topic_id ORDER BY i.created_at, i.slug`,
    );
    const text = async (id: string | null): Promise<Text | null> => {
      if (!id) return null;
      const r = await c.query<{ title: string; summary: string; body: string; doc: Doc | null }>(
        "SELECT title, summary, body, doc FROM content_revisions WHERE id = $1",
        [id],
      );
      const row = r.rows[0];
      return row ? { title: row.title, summary: row.summary, body: row.body, doc: row.doc ?? null } : null;
    };
    const articles: ExportedArticle[] = [];
    for (const i of items.rows) {
      const tags = await c.query<{ name: string; kind: string; slug: string }>(
        "SELECT t.name, t.kind, t.slug FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = $1 ORDER BY t.name",
        [i.id],
      );
      const published = await text(i.published_revision_id);
      const draft = i.draft_revision_id !== i.published_revision_id ? await text(i.draft_revision_id) : null;
      articles.push({
        slug: i.slug,
        language: i.language,
        level: i.level,
        topic: i.topic,
        tags: tags.rows,
        state: i.published_revision_id ? "published" : i.withdrawn_at ? "withdrawn" : "draft",
        publishedAt: i.published_at ? i.published_at.toISOString() : null,
        published,
        draft,
      });
    }
    await c.query("COMMIT");
    return { format: "knowledge-articles", version: 1, exportedAt: new Date().toISOString(), articles };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

export function summarize(bundle: Bundle) {
  const a = bundle.articles;
  const by = (s: string) => a.filter((x) => x.state === s).length;
  return {
    exported: a.length,
    published: by("published"),
    withdrawn: by("withdrawn"),
    draft: by("draft"),
    withPendingDraft: a.filter((x) => x.state === "published" && x.draft).length,
    tags: new Set(a.flatMap((x) => x.tags.map((t) => t.slug))).size,
  };
}

export interface SeedCounts {
  inserted: number;
  claimed: number;
  alreadyOwned: number;
  failed: number;
  topicsMissing: number;
}

/**
 * Seeds `bundle` for the app-auth account with `email`, per article by slug: inserted when missing, claimed when it
 * exists and its owner isn't an app-auth account, left when an app-auth account owns it. Idempotent.
 */
export async function seedArticles(
  p: pg.Pool,
  bundle: Bundle,
  email: string,
  roles: readonly { key: string; grants: readonly string[] }[],
): Promise<SeedCounts> {
  if (bundle.format !== "knowledge-articles" || bundle.version !== 1)
    throw new BundleError("not a knowledge-articles v1 bundle");
  const user = (
    await p.query<{ id: string }>("SELECT id FROM app_auth_users WHERE email = $1", [email.trim().toLowerCase()])
  ).rows[0];
  if (!user) throw new BundleError("no Knowledge account has that address yet: register it first, then seed");
  // The owner seeds as an editor would: every permission Knowledge has, for this one run.
  const actor: Actor = {
    subject: user.id,
    permissions: permissionsFor(
      roles.map((r) => r.key),
      roles,
    ),
  };
  const counts: SeedCounts = { inserted: 0, claimed: 0, alreadyOwned: 0, failed: 0, topicsMissing: 0 };
  for (const a of bundle.articles) {
    const existing = (
      await p.query<{ id: string; app_owned: boolean }>(
        `SELECT i.id, EXISTS (SELECT 1 FROM app_auth_users u WHERE u.id::text = i.owner_subject) AS app_owned
           FROM content_items i WHERE i.slug = $1`,
        [a.slug],
      )
    ).rows[0];
    if (existing) {
      if (existing.app_owned) {
        counts.alreadyOwned++;
        continue;
      }
      await p.query("UPDATE content_items SET owner_subject = $2, updated_at = now() WHERE id = $1", [
        existing.id,
        user.id,
      ]);
      counts.claimed++;
      continue;
    }
    const first = a.published ?? a.draft;
    if (!first) {
      counts.failed++;
      continue;
    }
    const created = await createArticle(p, actor, { slug: a.slug, draft: toDraft(first) });
    if (!created.ok) {
      counts.failed++;
      // The slug or text was refused (e.g. an address now used as a redirect).
      continue;
    }
    if (a.published) {
      const pub = await publishRevision(p, actor, { id: created.id, revisionId: created.revisionId });
      if (pub.ok && a.publishedAt) {
        // Keep the original publication time (feeds, lists and search sort by it).
        const c = await p.connect();
        try {
          await c.query("BEGIN");
          await c.query("UPDATE content_items SET published_at = $2 WHERE id = $1", [created.id, a.publishedAt]);
          await refreshSearchDocument(c as never, created.id);
          await c.query("COMMIT");
        } catch (err) {
          await c.query("ROLLBACK").catch(() => undefined);
          throw err;
        } finally {
          c.release();
        }
      }
      if (a.draft)
        await saveDraft(p, actor, { id: created.id, expectedRevisionId: created.revisionId, draft: toDraft(a.draft) });
    }
    for (const t of a.tags) await createTag(p, actor, { slug: t.slug, name: t.name, kind: t.kind as never });
    let topic = a.topic;
    if (topic && !(await p.query("SELECT 1 FROM topics WHERE slug = $1", [topic])).rowCount) {
      counts.topicsMissing++;
      topic = null;
    }
    await classify(p, actor, {
      id: created.id,
      topicSlug: topic,
      level: a.level,
      tags: a.tags.map((t) => t.name),
      language: a.language,
    });
    if (a.state === "withdrawn") {
      // A withdrawn article was public once: publish its text, then withdraw it, so it is withdrawn here too.
      await publishRevision(p, actor, { id: created.id, revisionId: created.revisionId });
      await withdrawArticle(p, actor, { id: created.id });
    }
    counts.inserted++;
  }
  return counts;
}
