/**
 * Classes: a roster for one course, run by whoever manages the course (its owner, or knowledge.courses.manage.any).
 * A learner asks to join with the class's code and is in only once the instructor approves. The class ranking is for
 * its active members and those instructors; a member is on it only if they said so for this class, which says nothing
 * about the public ranking, nor the other way round. Members are named by username and a membership id only.
 */
import { randomInt, randomUUID } from "node:crypto";
import type pg from "pg";
import { canManageCourse, type Actor } from "./policy";
import { accountIsLive, BEST_SCORES, rankSql, toBoard, TOP_RANKS, type Board, type RankedRow } from "./rankings";

type Pool = Pick<pg.Pool, "query">;

export type MemberStatus = "pending" | "active" | "removed";
export const CLASS_LIMITS = { name: 80, perCourse: 50 } as const;

// No 0/O, 1/I: a code is read out loud and typed over. 32 letters, ten of them: 50 bits.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
export const cleanCode = (raw: string) => raw.toUpperCase().replace(/[\s-]/g, "");

async function manages(pool: Pool, actor: Actor, courseId: string): Promise<boolean> {
  const { rows } = await pool.query<{ owner_subject: string }>("SELECT owner_subject FROM courses WHERE id = $1", [
    courseId,
  ]);
  return Boolean(rows[0] && canManageCourse(actor, { ownerSubject: rows[0].owner_subject }));
}

const courseOf = async (pool: Pool, classId: string): Promise<string | null> =>
  (await pool.query<{ course_id: string }>("SELECT course_id FROM classes WHERE id = $1", [classId])).rows[0]
    ?.course_id ?? null;

/** The course of a class this person may run, or null. */
async function managedCourse(pool: Pool, actor: Actor, classId: string): Promise<string | null> {
  const courseId = await courseOf(pool, classId);
  return courseId && (await manages(pool, actor, courseId)) ? courseId : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Instructors

export interface StudioClass {
  id: string;
  name: string;
  joinCode: string;
  members: { id: string; username: string | null; avatar: string | null; status: MemberStatus; requestedAt: string }[];
}

/** A course's open classes with their rosters; null when the person doesn't manage the course. */
export async function listStudioClasses(pool: Pool, actor: Actor, courseId: string): Promise<StudioClass[] | null> {
  if (!(await manages(pool, actor, courseId))) return null;
  const [classes, members] = await Promise.all([
    pool.query<{ id: string; name: string; join_code: string }>(
      "SELECT id, name, join_code FROM classes WHERE course_id = $1 AND archived_at IS NULL ORDER BY created_at DESC, id",
      [courseId],
    ),
    pool.query<{
      id: string;
      class_id: string;
      username: string | null;
      avatar: string | null;
      status: MemberStatus;
      requested_at: Date;
    }>(
      `SELECT m.id, m.class_id, p.username, p.avatar, m.status, m.requested_at
       FROM class_members m JOIN classes c ON c.id = m.class_id LEFT JOIN learner_profiles p ON p.subject = m.subject
       WHERE c.course_id = $1 AND c.archived_at IS NULL
       ORDER BY CASE m.status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, lower(p.username), m.id`,
      [courseId],
    ),
  ]);
  return classes.rows.map((c) => ({
    id: c.id,
    name: c.name,
    joinCode: c.join_code,
    members: members.rows
      .filter((m) => m.class_id === c.id)
      .map((m) => ({
        id: m.id,
        username: m.username,
        avatar: m.avatar,
        status: m.status,
        requestedAt: m.requested_at.toISOString(),
      })),
  }));
}

export async function createClass(
  pool: Pool,
  actor: Actor,
  courseId: string,
  rawName: string,
): Promise<{ ok: true; id: string } | { ok: false; error: "not_found" | "invalid" | "too_many" }> {
  if (!(await manages(pool, actor, courseId))) return { ok: false, error: "not_found" };
  const name = rawName.replace(/\s+/g, " ").trim();
  if (!name || name.length > CLASS_LIMITS.name) return { ok: false, error: "invalid" };
  const id = randomUUID();
  const { rowCount } = await pool.query(
    `INSERT INTO classes (id, course_id, name, join_code, created_by) SELECT $1, $2, $3, $4, $5
     WHERE (SELECT count(*) FROM classes WHERE course_id = $2 AND archived_at IS NULL) < $6`,
    [id, courseId, name, newCode(), actor.subject, CLASS_LIMITS.perCourse],
  );
  return rowCount ? { ok: true, id } : { ok: false, error: "too_many" };
}

/** Replace the code (the old one stops working), or archive the class (nobody can open it any more). */
export async function changeClass(
  pool: Pool,
  actor: Actor,
  classId: string,
  change: "new_code" | "archive",
): Promise<string | null> {
  const courseId = await managedCourse(pool, actor, classId);
  if (!courseId) return null;
  if (change === "new_code")
    await pool.query("UPDATE classes SET join_code = $2 WHERE id = $1 AND archived_at IS NULL", [classId, newCode()]);
  else await pool.query("UPDATE classes SET archived_at = now() WHERE id = $1 AND archived_at IS NULL", [classId]);
  return courseId;
}

/** Approve someone who asked (or was removed earlier), or remove them: they are out of the ranking at once. */
export async function decideMember(
  pool: Pool,
  actor: Actor,
  memberId: string,
  status: "active" | "removed",
): Promise<string | null> {
  const { rows } = await pool.query<{ class_id: string }>("SELECT class_id FROM class_members WHERE id = $1", [
    memberId,
  ]);
  const courseId = rows[0] ? await managedCourse(pool, actor, rows[0].class_id) : null;
  if (!courseId) return null;
  await pool.query(
    `UPDATE class_members SET status = $2, decided_at = now(), decided_by = $3,
       on_board = CASE WHEN $2 = 'active' THEN on_board ELSE false END
     WHERE id = $1 AND status <> $2`,
    [memberId, status, actor.subject],
  );
  return courseId;
}

// ---------------------------------------------------------------------------------------------------------------
// Learners

export async function requestToJoin(
  pool: Pool,
  subject: string,
  rawCode: string,
): Promise<{ ok: true; already: boolean } | { ok: false; error: "unknown_code" | "no_username" | "removed" }> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM classes WHERE join_code = $1 AND archived_at IS NULL",
    [cleanCode(rawCode)],
  );
  if (!rows[0]) return { ok: false, error: "unknown_code" };
  const { rowCount } = await pool.query(
    `INSERT INTO class_members (id, class_id, subject) SELECT $1, $2, subject FROM learner_profiles WHERE subject = $3
     ON CONFLICT (class_id, subject) DO NOTHING`,
    [randomUUID(), rows[0].id, subject],
  );
  if (rowCount) return { ok: true, already: false };
  const member = (
    await pool.query<{ status: MemberStatus }>(
      "SELECT status FROM class_members WHERE class_id = $1 AND subject = $2",
      [rows[0].id, subject],
    )
  ).rows[0];
  if (!member) return { ok: false, error: "no_username" };
  return member.status === "removed" ? { ok: false, error: "removed" } : { ok: true, already: true };
}

export interface MyClass {
  id: string;
  name: string;
  courseTitle: string;
  status: "pending" | "active";
}

export async function myClasses(pool: Pool, subject: string): Promise<MyClass[]> {
  const { rows } = await pool.query<{ id: string; name: string; title: string; status: "pending" | "active" }>(
    `SELECT c.id, c.name, r.title, m.status FROM class_members m JOIN classes c ON c.id = m.class_id
     JOIN courses co ON co.id = c.course_id JOIN course_revisions r ON r.id = co.published_revision_id
     WHERE m.subject = $1 AND m.status IN ('pending', 'active') AND c.archived_at IS NULL ORDER BY c.name, c.id`,
    [subject],
  );
  return rows.map((r) => ({ id: r.id, name: r.name, courseTitle: r.title, status: r.status }));
}

/** Leave, or take a request back. Someone the instructor removed stays removed. */
export async function leaveClass(pool: Pool, subject: string, classId: string): Promise<void> {
  await pool.query("DELETE FROM class_members WHERE class_id = $1 AND subject = $2 AND status <> 'removed'", [
    classId,
    subject,
  ]);
}

/**
 * The member's own choice to be in this class's ranking. False when they aren't an active member with a username. The
 * username is locked meanwhile, so giving it up at the same moment can't leave this consent behind (removeUsername).
 */
export async function setOnClassBoard(pool: Pool, subject: string, classId: string, on: boolean): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE class_members m SET on_board = $3 FROM classes c
     WHERE c.id = m.class_id AND c.archived_at IS NULL AND m.class_id = $1 AND m.subject = $2 AND m.status = 'active'
       AND (NOT $3 OR EXISTS (SELECT 1 FROM learner_profiles p WHERE p.subject = m.subject FOR KEY SHARE))`,
    [classId, subject, on],
  );
  return Boolean(rowCount);
}

export interface ClassView {
  id: string;
  name: string;
  /** `public` is false for an instructor's class on a course that isn't published. */
  course: { id: string; slug: string; title: string; public: boolean };
  /** The viewer runs the course; they see the ranking and are not on it by that alone. */
  instructor: boolean;
  member: { onBoard: boolean } | null;
  board: Board;
}

/** A class with its ranking, for an active member or an instructor of the course; null (a 404) to anyone else. */
export async function getClass(
  pool: Pool,
  viewer: Actor,
  classId: string,
  { preview = false }: { preview?: boolean } = {},
): Promise<ClassView | null> {
  const row = (
    await pool.query<{
      name: string;
      course_id: string;
      slug: string;
      title: string;
      public: boolean;
      owner_subject: string;
      status: MemberStatus | null;
      on_board: boolean | null;
    }>(
      `SELECT c.name, c.course_id, co.slug, r.title, co.published_revision_id IS NOT NULL AS public, co.owner_subject, m.status, m.on_board
       FROM classes c JOIN courses co ON co.id = c.course_id
       JOIN course_revisions r ON r.id = coalesce(co.published_revision_id, co.draft_revision_id)
       LEFT JOIN class_members m ON m.class_id = c.id AND m.subject = $2
       WHERE c.id = $1 AND c.archived_at IS NULL`,
      [classId, viewer.subject],
    )
  ).rows[0];
  if (!row) return null;
  const instructor = canManageCourse(viewer, { ownerSubject: row.owner_subject });
  const member = row.public && row.status === "active" ? { onBoard: Boolean(row.on_board) } : null;
  if (!instructor && !member) return null;
  const { rows } = await pool.query<RankedRow>(
    rankSql(`SELECT p.subject, p.username, p.avatar, s.score FROM (${BEST_SCORES}) s
      JOIN learner_profiles p ON p.subject = s.subject
      JOIN class_members m ON m.subject = p.subject AND m.class_id = $4 AND m.status = 'active'
      WHERE (m.on_board ${preview ? "OR p.subject = $2" : ""}) AND ${accountIsLive("p")}`),
    [row.course_id, viewer.subject, TOP_RANKS, classId],
  );
  return {
    id: classId,
    name: row.name,
    course: { id: row.course_id, slug: row.slug, title: row.title, public: row.public },
    instructor,
    member,
    board: toBoard(rows),
  };
}
