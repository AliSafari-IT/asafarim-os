/**
 * Who wrote what, in words. The database knows articles only by the author's identifier (a subject), and the
 * platform SDK can check permissions but can't look a person up, so the app keeps the display name each author's
 * own sign-in presented: one row per author in `authors`, refreshed whenever they use the studio. Knowledge's own
 * accounts (app-auth) present no name, so an author can also choose one at /account; a chosen name always wins.
 *
 * Public, so held to a strict rule: only a *name*. An email address is never a name here, and is never stored.
 */
import type pg from "pg";

/** The longest name kept (the table checks the same limit). */
export const MAX_NAME = 80;

// Invisible characters that can reorder or hide text around a name: control characters (\p{Cc}), the zero-width
// space, the left-to-right and right-to-left marks, the line and paragraph separators, the bidirectional
// embeddings, overrides and isolates, and the byte-order mark. The zero-width joiner and non-joiner stay: some
// scripts (Persian, Indic) spell real names with them.
const INVISIBLE = /[\p{Cc}\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu;

/** A name fit to show the public, or null when there isn't one (empty, or it looks like an email address). */
export function cleanDisplayName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.normalize("NFC").replace(INVISIBLE, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME).trim();
  if (!name) return null;
  if (name.includes("@")) return null;
  return name;
}

/** Up to two letters for an avatar: "Ali Safari" is "AS", "Madonna" is "MA". */
export function initialsOf(name: string | null): string {
  const words = (name ?? "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return "K";
  const letters =
    words.length === 1
      ? Array.from(words[0]!).slice(0, 2)
      : [Array.from(words[0]!)[0]!, Array.from(words[words.length - 1]!)[0]!];
  return letters.join("").toUpperCase();
}

/**
 * Remember the display name a signed-in person presented. A name that isn't fit to show (cleanDisplayName) is
 * ignored, and an unchanged name writes nothing, so this is cheap enough to call on every studio request.
 */
export async function rememberAuthor(pool: Pick<pg.Pool, "query">, subject: string, rawName: unknown): Promise<void> {
  const name = cleanDisplayName(rawName);
  if (!name) return;
  await pool.query(
    `INSERT INTO authors (subject, display_name) VALUES ($1, $2)
     ON CONFLICT (subject) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = now()
     WHERE NOT authors.chosen AND authors.display_name IS DISTINCT FROM EXCLUDED.display_name`,
    [subject, name],
  );
}

export type AuthorNameError = "author_name_empty" | "author_name_email" | "author_name_long" | "author_name_invalid";

/** A name an author typed. Unlike a sign-in's name it is never shortened or ignored: they are told what is wrong. */
export function checkAuthorName(raw: unknown): { ok: true; name: string } | { ok: false; error: AuthorNameError } {
  if (typeof raw !== "string") return { ok: false, error: "author_name_empty" };
  // NFKC turns look-alikes such as the full-width at sign into the plain one.
  if (raw.normalize("NFKC").includes("@")) return { ok: false, error: "author_name_email" };
  const tidy = raw.normalize("NFC").replace(INVISIBLE, " ").replace(/\s+/g, " ").trim();
  if (!tidy) return { ok: false, error: "author_name_empty" };
  if (tidy.length > MAX_NAME) return { ok: false, error: "author_name_long" };
  const name = cleanDisplayName(tidy);
  return name && /\p{L}/u.test(name) ? { ok: true, name } : { ok: false, error: "author_name_invalid" };
}

/** The name on this person's articles, and whether they chose it; null when their articles credit the site. */
export async function getAuthorName(
  pool: Pick<pg.Pool, "query">,
  subject: string,
): Promise<{ name: string; chosen: boolean } | null> {
  const { rows } = await pool.query<{ name: string; chosen: boolean }>(
    "SELECT display_name AS name, chosen FROM authors WHERE subject = $1",
    [subject],
  );
  return rows[0] ?? null;
}

/** Keep the name an author chose. Every article they own shows it at once, those already published included. */
export async function chooseAuthorName(
  pool: Pick<pg.Pool, "query">,
  subject: string,
  raw: unknown,
): Promise<{ ok: true; name: string } | { ok: false; error: AuthorNameError }> {
  const checked = checkAuthorName(raw);
  if (!checked.ok) return checked;
  await pool.query(
    `INSERT INTO authors (subject, display_name, chosen) VALUES ($1, $2, true)
     ON CONFLICT (subject) DO UPDATE SET display_name = EXCLUDED.display_name, chosen = true, updated_at = now()`,
    [subject, checked.name],
  );
  return checked;
}

/** No author name any more: their articles credit the site, until a sign-in that carries a name uses the studio. */
export async function removeAuthorName(pool: Pick<pg.Pool, "query">, subject: string): Promise<void> {
  await pool.query("DELETE FROM authors WHERE subject = $1", [subject]);
}
