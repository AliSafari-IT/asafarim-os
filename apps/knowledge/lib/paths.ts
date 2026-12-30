/**
 * Learning paths: suggested sequences of courses, with what they lead to. Edited in the Studio by whoever manages every
 * course (knowledge.courses.manage.any). Guests see a published path, with only its courses that are public now.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CatalogCourse } from "./learning";
import { seesAllCourses, type Actor } from "./policy";
import { isSlug } from "./validation";

type Pool = Pick<pg.Pool, "connect" | "query">;

export const PATH_LEVELS = ["beginner", "intermediate", "advanced"] as const;
export type PathLevel = (typeof PATH_LEVELS)[number];
export const PATH_KINDS = ["guided", "project"] as const;
export type PathKind = (typeof PATH_KINDS)[number];
export const PATH_LIMITS = { title: 200, outcome: 500, prerequisites: 300, courses: 8 } as const;

export interface LearningPath {
  slug: string;
  title: string;
  outcome: string;
  prerequisites: string;
  level: PathLevel;
  kind: PathKind;
  courses: CatalogCourse[];
  lessons: number;
  minutes: number;
}

interface PathRow {
  id: string;
  slug: string;
  title: string;
  outcome: string;
  prerequisites: string;
  level: PathLevel;
  kind: PathKind;
  position: number;
  published: boolean;
  course_ids: string[];
}

const SELECT = `SELECT p.*, coalesce(array_agg(pc.course_id ORDER BY pc.position) FILTER (WHERE pc.course_id IS NOT NULL), '{}') AS course_ids
  FROM learning_paths p LEFT JOIN learning_path_courses pc ON pc.path_id = p.id`;

/** The paths guests see, in their order. One without a public course is left out: it has nowhere to start. */
export async function listPaths(pool: Pick<Pool, "query">, catalog: readonly CatalogCourse[]): Promise<LearningPath[]> {
  const { rows } = await pool.query<PathRow>(
    `${SELECT} WHERE p.published GROUP BY p.id ORDER BY p.position, p.title, p.id`,
  );
  const byId = new Map(catalog.map((c) => [c.id, c]));
  return rows.flatMap((r) => {
    const courses = r.course_ids.flatMap((id) => byId.get(id) ?? []);
    if (!courses.length) return [];
    return [
      {
        slug: r.slug,
        title: r.title,
        outcome: r.outcome,
        prerequisites: r.prerequisites,
        level: r.level,
        kind: r.kind,
        courses,
        lessons: courses.reduce((n, c) => n + c.lessons, 0),
        minutes: courses.reduce((n, c) => n + c.minutes, 0),
      },
    ];
  });
}

export interface StudioPath extends Omit<PathRow, "course_ids"> {
  courseIds: string[];
}

export async function listStudioPaths(pool: Pick<Pool, "query">, actor: Actor): Promise<StudioPath[]> {
  if (!seesAllCourses(actor)) return [];
  const { rows } = await pool.query<PathRow>(`${SELECT} GROUP BY p.id ORDER BY p.position, p.title, p.id`);
  return rows.map(({ course_ids, ...r }) => ({ ...r, courseIds: course_ids }));
}

/** Every course, for the path form: a course missing from its list would drop out of the path on the next save. */
export async function listPathCourses(
  pool: Pick<Pool, "query">,
  actor: Actor,
): Promise<{ id: string; title: string; public: boolean }[]> {
  if (!seesAllCourses(actor)) return [];
  const { rows } = await pool.query<{ id: string; title: string; public: boolean }>(
    `SELECT c.id, r.title, c.published_revision_id IS NOT NULL AS public FROM courses c
     JOIN course_revisions r ON r.id = c.draft_revision_id ORDER BY lower(r.title), c.id`,
  );
  return rows;
}

export interface PathInput {
  /** Null creates one. */
  id: string | null;
  slug: string;
  title: string;
  outcome: string;
  prerequisites: string;
  level: string;
  kind: string;
  position: number;
  published: boolean;
  courseIds: string[];
}

export type PathError = "forbidden" | "not_found" | "invalid" | "slug_taken" | "unknown_course" | "no_courses";

export async function savePath(
  pool: Pool,
  actor: Actor,
  input: PathInput,
): Promise<{ ok: true; id: string } | { ok: false; error: PathError }> {
  if (!seesAllCourses(actor)) return { ok: false, error: "forbidden" };
  const text = (s: string) => s.replace(/\s+/g, " ").trim();
  const p = {
    ...input,
    title: text(input.title),
    outcome: text(input.outcome),
    prerequisites: text(input.prerequisites),
  };
  const courseIds = [...new Set(p.courseIds)];
  if (
    !isSlug(p.slug) ||
    !p.title ||
    p.title.length > PATH_LIMITS.title ||
    !p.outcome ||
    p.outcome.length > PATH_LIMITS.outcome ||
    p.prerequisites.length > PATH_LIMITS.prerequisites ||
    !(PATH_LEVELS as readonly string[]).includes(p.level) ||
    !(PATH_KINDS as readonly string[]).includes(p.kind) ||
    !Number.isInteger(p.position) ||
    Math.abs(p.position) > 1000 ||
    courseIds.length > PATH_LIMITS.courses
  )
    return { ok: false, error: "invalid" };
  if (p.published && !courseIds.length) return { ok: false, error: "no_courses" };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const fail = async (error: PathError) => {
      await client.query("ROLLBACK");
      return { ok: false, error } as const;
    };
    const known = await client.query("SELECT id FROM courses WHERE id = ANY($1::text[]) FOR SHARE", [courseIds]);
    if (known.rowCount !== courseIds.length) return await fail("unknown_course");
    const id = p.id ?? randomUUID();
    if (p.id) {
      const row = await client.query("SELECT 1 FROM learning_paths WHERE id = $1 FOR UPDATE", [id]);
      if (!row.rowCount) return await fail("not_found");
    }
    const taken = await client.query("SELECT 1 FROM learning_paths WHERE slug = $1 AND id <> $2", [p.slug, id]);
    if (taken.rowCount) return await fail("slug_taken");
    await client.query(
      `INSERT INTO learning_paths (id, slug, title, outcome, prerequisites, level, kind, position, published, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET slug = $2, title = $3, outcome = $4, prerequisites = $5, level = $6, kind = $7,
         position = $8, published = $9, updated_by = $10, updated_at = now()`,
      [id, p.slug, p.title, p.outcome, p.prerequisites, p.level, p.kind, p.position, p.published, actor.subject],
    );
    await client.query("DELETE FROM learning_path_courses WHERE path_id = $1", [id]);
    await client.query(
      `INSERT INTO learning_path_courses (path_id, course_id, position)
       SELECT $1, c.id, c.ord - 1 FROM unnest($2::text[]) WITH ORDINALITY AS c (id, ord)`,
      [id, courseIds],
    );
    await client.query("COMMIT");
    return { ok: true, id };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    // The unique index decides when two editors pick the same address at once.
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505" && e.constraint?.includes("slug")) return { ok: false, error: "slug_taken" };
    throw err;
  } finally {
    client.release();
  }
}

export async function deletePath(pool: Pick<Pool, "query">, actor: Actor, id: string): Promise<boolean> {
  if (!seesAllCourses(actor)) return false;
  return Boolean((await pool.query("DELETE FROM learning_paths WHERE id = $1", [id])).rowCount);
}
