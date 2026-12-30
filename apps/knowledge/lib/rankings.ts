/**
 * A course's ranking: each learner's best server-graded score, on the assessment as it is now. Only learners who chose
 * a username AND joined this ranking exist here: everyone else is left out in the query, before ranking, counting and
 * limiting, so there is no gap, no count and no "anonymous" row that would give them away. What leaves this module is
 * a rank, a username with its avatar, a score and whether the row is the viewer's own: never an account id or an email address.
 */
import type pg from "pg";
import { authMode } from "./auth-mode";

type Pool = Pick<pg.Pool, "query">;

export const TOP_RANKS = 10;

export interface BoardRow {
  rank: number;
  username: string;
  /** One of lib/avatars.ts, or null. */
  avatar: string | null;
  score: number;
  me: boolean;
}

export interface Board {
  /** The first ten ranks; equal scores share one, so there can be more than ten rows. */
  top: BoardRow[];
  /** The viewer's own row when it is below those. */
  mine: BoardRow | null;
  participants: number;
}

export type RankedRow = BoardRow & { participants: number };

export const toBoard = (rows: RankedRow[]): Board => {
  const clean = rows.map(({ rank, username, avatar, score, me }) => ({ rank, username, avatar, score, me }));
  return {
    top: clean.filter((r) => r.rank <= TOP_RANKS),
    mine: clean.find((r) => r.me && r.rank > TOP_RANKS) ?? null,
    participants: rows[0]?.participants ?? 0,
  };
};

/** The valid results of the current edition, one per learner: submitted in time, graded by the server. $1 = course. */
export const BEST_SCORES = `SELECT a.subject, max(a.score) AS score FROM assessment_attempts a
  WHERE a.course_id = $1 AND a.submitted_at IS NOT NULL AND NOT a.expired AND a.score IS NOT NULL
    AND a.edition = (SELECT knowledge_assessment_edition($1))
  GROUP BY a.subject`;

/** With Knowledge's own accounts, one that was deleted or disabled is out at once. */
export const accountIsLive = (alias: string) =>
  authMode() === "app-auth"
    ? `EXISTS (SELECT 1 FROM app_auth_users u WHERE u.id::text = ${alias}.subject AND u.disabled_at IS NULL)`
    : "TRUE";

/** Rank the learners `eligible` selects (as `subject, username, avatar, score`). $2 = the viewer, $3 = the number of ranks. */
export const rankSql = (eligible: string) => `WITH eligible AS (${eligible}),
  ranked AS (
    SELECT rank() OVER (ORDER BY score DESC)::int AS rank, username, avatar, score,
           coalesce(subject = $2::text, false) AS me, (count(*) OVER ())::int AS participants
    FROM eligible
  )
  SELECT rank, username, avatar, score, me, participants FROM ranked WHERE rank <= $3 OR me
  ORDER BY rank, lower(username) COLLATE "C"`;

/** Is there a ranking for this course: published, with an assessment learners can take. */
export async function hasBoard(pool: Pool, courseId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM assessments a JOIN courses c ON c.id = a.course_id
     WHERE a.course_id = $1 AND a.status = 'open' AND c.published_revision_id IS NOT NULL`,
    [courseId],
  );
  return Boolean(rowCount);
}

/**
 * The public ranking of a course. `preview` shows the viewer, and nobody else, where they would stand if they joined:
 * it needs their username and changes nothing.
 */
export async function getBoard(
  pool: Pool,
  courseId: string,
  viewer: string | null,
  { preview = false }: { preview?: boolean } = {},
): Promise<Board> {
  const { rows } = await pool.query<RankedRow>(
    rankSql(`SELECT p.subject, p.username, p.avatar, s.score FROM (${BEST_SCORES}) s
      JOIN learner_profiles p ON p.subject = s.subject
      WHERE (EXISTS (SELECT 1 FROM board_optins o WHERE o.course_id = $1 AND o.subject = p.subject)
             ${preview ? "OR p.subject = $2" : ""})
        AND ${accountIsLive("p")}`),
    [courseId, viewer, TOP_RANKS],
  );
  return toBoard(rows);
}

export async function isJoined(pool: Pool, courseId: string, subject: string): Promise<boolean> {
  const { rowCount } = await pool.query("SELECT 1 FROM board_optins WHERE course_id = $1 AND subject = $2", [
    courseId,
    subject,
  ]);
  return Boolean(rowCount);
}

/** The learner's own best score that would count, or null: they haven't taken this edition of the assessment. */
export async function myScore(pool: Pool, courseId: string, subject: string): Promise<number | null> {
  const { rows } = await pool.query<{ score: number }>(`SELECT score FROM (${BEST_SCORES}) s WHERE s.subject = $2`, [
    courseId,
    subject,
  ]);
  return rows[0]?.score ?? null;
}

export async function joinBoard(
  pool: Pool,
  subject: string,
  courseId: string,
): Promise<{ ok: true } | { ok: false; error: "not_open" | "no_username" }> {
  if (!(await hasBoard(pool, courseId))) return { ok: false, error: "not_open" };
  const { rowCount } = await pool.query(
    `INSERT INTO board_optins (course_id, subject) SELECT $1, subject FROM learner_profiles WHERE subject = $2
     ON CONFLICT (course_id, subject) DO UPDATE SET created_at = board_optins.created_at`,
    [courseId, subject],
  );
  return rowCount ? { ok: true } : { ok: false, error: "no_username" };
}

export async function leaveBoard(pool: Pool, subject: string, courseId: string): Promise<void> {
  await pool.query("DELETE FROM board_optins WHERE course_id = $1 AND subject = $2", [courseId, subject]);
}

/** The first of these courses with somebody in its ranking, for the home page; null leaves the section out. */
export async function firstBoard<T extends { id: string }>(
  pool: Pool,
  courses: readonly T[],
  viewer: string | null,
): Promise<{ course: T; board: Board } | null> {
  for (const course of courses.slice(0, 8)) {
    if (!(await hasBoard(pool, course.id))) continue;
    const board = await getBoard(pool, course.id, viewer);
    if (board.participants) return { course, board };
  }
  return null;
}

/** Whether the learner is in the first ten of any ranking they joined, now. */
export async function inATopTen(pool: Pool, subject: string): Promise<boolean> {
  const { rows } = await pool.query<{ course_id: string }>("SELECT course_id FROM board_optins WHERE subject = $1", [
    subject,
  ]);
  for (const r of rows)
    if ((await hasBoard(pool, r.course_id)) && (await getBoard(pool, r.course_id, subject)).top.some((x) => x.me))
      return true;
  return false;
}
