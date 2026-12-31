/**
 * A learner's public username: chosen by them or absent, and never filled in from an email address, an account name or
 * an account id. Without one a learner is in no ranking at all (lib/rankings.ts).
 */
import type pg from "pg";
import { assessmentTeaser } from "./assessments";
import { parseAvatar } from "./avatars";
import { inTransaction } from "./tx";

type Pool = Pick<pg.Pool, "query">;

export const USERNAME = { min: 3, max: 24 } as const;

/** Names that would read as the site speaking. */
const RESERVED = new Set([
  "admin",
  "administrator",
  "anonymous",
  "asafarim",
  "deleted",
  "guest",
  "instructor",
  "knowledge",
  "moderator",
  "null",
  "official",
  "owner",
  "root",
  "staff",
  "support",
  "system",
  "teacher",
  "undefined",
  "user",
  "you",
]);

export type UsernameError = "username_invalid" | "username_email" | "username_reserved" | "username_taken";

export function checkUsername(raw: unknown): { ok: true; username: string } | { ok: false; error: UsernameError } {
  if (typeof raw !== "string") return { ok: false, error: "username_invalid" };
  const username = raw.trim();
  if (username.includes("@")) return { ok: false, error: "username_email" };
  if (!/^[A-Za-z0-9_]{3,24}$/.test(username) || !/[A-Za-z0-9]/.test(username))
    return { ok: false, error: "username_invalid" };
  if (RESERVED.has(username.toLowerCase())) return { ok: false, error: "username_reserved" };
  return { ok: true, username };
}

export async function getUsername(pool: Pool, subject: string): Promise<string | null> {
  const { rows } = await pool.query<{ username: string }>("SELECT username FROM learner_profiles WHERE subject = $1", [
    subject,
  ]);
  return rows[0]?.username ?? null;
}

export interface Profile {
  username: string;
  avatar: string | null;
}

export async function getProfile(pool: Pool, subject: string): Promise<Profile | null> {
  const { rows } = await pool.query<Profile>("SELECT username, avatar FROM learner_profiles WHERE subject = $1", [
    subject,
  ]);
  return rows[0] ?? null;
}

/** The avatar shown beside the username; null for its first letter. False without a username, or for another value. */
export async function setAvatar(pool: Pool, subject: string, avatar: string | null): Promise<boolean> {
  if (avatar !== null && !parseAvatar(avatar)) return false;
  const { rowCount } = await pool.query(
    "UPDATE learner_profiles SET avatar = $2, updated_at = now() WHERE subject = $1",
    [subject, avatar],
  );
  return Boolean(rowCount);
}

export async function setUsername(
  pool: Pool,
  subject: string,
  raw: unknown,
): Promise<{ ok: true; username: string } | { ok: false; error: UsernameError }> {
  const checked = checkUsername(raw);
  if (!checked.ok) return checked;
  try {
    await pool.query(
      `INSERT INTO learner_profiles (subject, username) VALUES ($1, $2)
       ON CONFLICT (subject) DO UPDATE SET username = EXCLUDED.username, updated_at = now()`,
      [subject, checked.username],
    );
    return checked;
  } catch (err) {
    // The unique index decides, so two people asking at once can't both get it.
    if ((err as { code?: string }).code === "23505") return { ok: false, error: "username_taken" };
    throw err;
  }
}

/** No public name any more; every consent to be ranked goes with it: classes here, courses by ON DELETE CASCADE. */
export async function removeUsername(pool: Pick<pg.Pool, "connect">, subject: string): Promise<void> {
  await inTransaction(pool, async (c) => {
    // The profile first: a class opt-in under way holds it (setOnClassBoard), so its consent is seen and cleared here.
    await c.query("SELECT 1 FROM learner_profiles WHERE subject = $1 FOR UPDATE", [subject]);
    await c.query("UPDATE class_members SET on_board = false WHERE subject = $1 AND on_board", [subject]);
    await c.query("DELETE FROM learner_profiles WHERE subject = $1", [subject]);
  });
}

/** The public course rankings the learner joined; `open` is false while the course's assessment is closed. */
export async function joinedBoards(
  pool: Pool,
  subject: string,
): Promise<{ slug: string; title: string; open: boolean }[]> {
  const { rows } = await pool.query<{ slug: string; title: string }>(
    `SELECT c.slug, r.title FROM board_optins o JOIN courses c ON c.id = o.course_id
     JOIN course_revisions r ON r.id = coalesce(c.published_revision_id, c.draft_revision_id)
     WHERE o.subject = $1 AND c.published_revision_id IS NOT NULL ORDER BY r.title, c.slug`,
    [subject],
  );
  return Promise.all(rows.map(async (r) => ({ ...r, open: Boolean(await assessmentTeaser(pool, r.slug)) })));
}
