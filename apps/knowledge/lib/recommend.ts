/**
 * What to learn next, by plain rules over real progress, each with its reason: the next course of a path the learner is
 * on, else a beginner path to start; then published articles on the topics of the lessons they completed, that they
 * haven't completed as a lesson.
 */
import type pg from "pg";
import type { Dashboard } from "./learning";
import type { LearningPath } from "./paths";

export interface Recommendation {
  kind: "course" | "article";
  href: string;
  title: string;
  summary: string;
  why: string;
}

export function nextCourses(paths: readonly LearningPath[], d: Pick<Dashboard, "courses">): Recommendation[] {
  const mine = new Map(d.courses.map((c) => [c.slug, c]));
  const out = new Map<string, Recommendation>();
  const add = (c: LearningPath["courses"][number], why: string) => {
    if (!mine.has(c.slug) && !out.has(c.slug))
      out.set(c.slug, { kind: "course", href: `/courses/${c.slug}`, title: c.title, summary: c.summary, why });
  };
  for (const p of paths) {
    const at = p.courses.findLastIndex((c) => mine.has(c.slug));
    const next = at >= 0 ? p.courses.slice(at + 1).find((c) => !mine.has(c.slug)) : undefined;
    if (next) add(next, `Next after ${p.courses[at]!.title} in “${p.title}”`);
  }
  for (const p of paths) if (p.level === "beginner" && p.courses[0]) add(p.courses[0], `The start of “${p.title}”`);
  for (const p of paths) if (p.kind === "project" && p.courses[0]) add(p.courses[0], "Learn by building a project");
  return [...out.values()].slice(0, 2);
}

export async function relatedArticles(
  pool: Pick<pg.Pool, "query">,
  completedItems: readonly string[],
  limit = 2,
): Promise<Recommendation[]> {
  if (!completedItems.length) return [];
  const { rows } = await pool.query<{ slug: string; title: string; summary: string; topic: string }>(
    `SELECT i.slug, r.title, r.summary, t.name AS topic
     FROM content_items i JOIN content_revisions r ON r.id = i.published_revision_id JOIN topics t ON t.id = i.topic_id
     WHERE i.topic_id IN (SELECT topic_id FROM content_items WHERE id = ANY($1::text[]) AND topic_id IS NOT NULL)
       AND NOT (i.id = ANY($1::text[]))
       AND NOT EXISTS (SELECT 1 FROM course_lessons l JOIN courses c ON c.published_revision_id = l.revision_id
                       WHERE l.item_id = i.id)
     ORDER BY i.published_at DESC, i.id LIMIT $2`,
    [completedItems, limit],
  );
  return rows.map((r) => ({
    kind: "article",
    href: `/articles/${r.slug}`,
    title: r.title,
    summary: r.summary,
    why: `More on ${r.topic}, which you have been studying`,
  }));
}
