/**
 * Knowledge's courses (and their assessments) as a portable bundle, and seeding them into an app-auth account: the
 * course half of K1 (lib/article-bundle.ts), so a fresh copy (qa.asafarim.dev) can show the courses production shows.
 * Used by the operator CLI (cli/knowledge-cli.ts); the articles are seeded first, because a lesson is an article.
 *
 * Only content travels: course texts, modules, lessons (by article slug), study cards, covers, assessment settings
 * and questions. No account ids, no learners' attempts or progress, no likes or comments, no uploaded images.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { QuestionOption } from "./assessment-core";
import { BundleError } from "./article-bundle";
import { type CourseCover, type CourseDraft, insertRevision } from "./courses";

export interface ExportedLesson {
  /** Stable across a course's revisions (the lesson's URL); kept, so assessment questions still name their lesson. */
  lessonId: string;
  /** The lesson's article, by slug: pinned on seeding to that article's published revision where it is seeded. */
  article: string;
}

export interface CourseText {
  title: string;
  summary: string;
  cover: CourseCover;
  modules: { title: string; lessons: ExportedLesson[] }[];
  cards: { cardId: string; front: string; back: string }[];
}

export interface ExportedQuestion {
  kind: string;
  prompt: string;
  options: QuestionOption[];
  explanation: string;
  lessonId: string | null;
  difficulty: string;
  status: string;
  source: string;
  /** An https address or SVG code; an uploaded image isn't carried (hadUpload says one was left out). */
  image: { url: string; svg: string; alt: string; hadUpload: boolean };
}

export interface ExportedCourse {
  slug: string;
  state: "published" | "withdrawn" | "draft";
  publishedAt: string | null;
  published: CourseText | null;
  /** The draft head when it differs from the published revision (or the only text of a draft course). */
  draft: CourseText | null;
  assessment: {
    status: string;
    questionsPerAttempt: number;
    passPercent: number;
    questions: ExportedQuestion[];
  } | null;
}

export interface CourseBundle {
  format: "knowledge-courses";
  version: 1;
  exportedAt: string;
  courses: ExportedCourse[];
}

type Q = Pick<pg.PoolClient, "query">;

async function readText(c: Q, revisionId: string): Promise<CourseText> {
  const rev = (
    await c.query<{ title: string; summary: string; cover_url: string; cover_svg: string; cover_alt: string }>(
      "SELECT title, summary, cover_url, cover_svg, cover_alt FROM course_revisions WHERE id = $1",
      [revisionId],
    )
  ).rows[0]!;
  const modules = (
    await c.query<{ position: number; title: string }>(
      "SELECT position, title FROM course_modules WHERE revision_id = $1 ORDER BY position",
      [revisionId],
    )
  ).rows;
  const lessons = (
    await c.query<{ lesson_id: string; module_position: number; slug: string }>(
      `SELECT l.lesson_id, l.module_position, i.slug FROM course_lessons l JOIN content_items i ON i.id = l.item_id
       WHERE l.revision_id = $1 ORDER BY l.module_position, l.position`,
      [revisionId],
    )
  ).rows;
  const cards = (
    await c.query<{ card_id: string; front: string; back: string }>(
      "SELECT card_id, front, back FROM course_cards WHERE revision_id = $1 ORDER BY position",
      [revisionId],
    )
  ).rows;
  return {
    title: rev.title,
    summary: rev.summary,
    cover: { url: rev.cover_url, svg: rev.cover_svg, alt: rev.cover_alt },
    modules: modules.map((m) => ({
      title: m.title,
      lessons: lessons
        .filter((l) => l.module_position === m.position)
        .map((l) => ({ lessonId: l.lesson_id, article: l.slug })),
    })),
    cards: cards.map((k) => ({ cardId: k.card_id, front: k.front, back: k.back })),
  };
}

/** Every course with its assessment, in one read-only transaction. */
export async function exportCourses(p: pg.Pool): Promise<CourseBundle> {
  const c = await p.connect();
  try {
    await c.query("BEGIN READ ONLY");
    const rows = (
      await c.query<{
        id: string;
        slug: string;
        draft_revision_id: string;
        published_revision_id: string | null;
        published_at: Date | null;
        withdrawn_at: Date | null;
      }>(
        `SELECT id, slug, draft_revision_id, published_revision_id, published_at, withdrawn_at
           FROM courses ORDER BY created_at, slug`,
      )
    ).rows;
    const courses: ExportedCourse[] = [];
    for (const r of rows) {
      const published = r.published_revision_id ? await readText(c, r.published_revision_id) : null;
      const draft = r.draft_revision_id !== r.published_revision_id ? await readText(c, r.draft_revision_id) : null;
      const a = (
        await c.query<{ status: string; questions_per_attempt: number; pass_percent: number }>(
          "SELECT status, questions_per_attempt, pass_percent FROM assessments WHERE course_id = $1",
          [r.id],
        )
      ).rows[0];
      const questions = a
        ? (
            await c.query<{
              kind: string;
              prompt: string;
              options: QuestionOption[];
              explanation: string;
              lesson_id: string | null;
              difficulty: string;
              status: string;
              source: string;
              image_url: string;
              image_svg: string;
              image_asset_id: string | null;
              image_alt: string;
            }>(
              `SELECT kind, prompt, options, explanation, lesson_id, difficulty, status, source, image_url, image_svg,
                      image_asset_id, image_alt
                 FROM assessment_questions WHERE course_id = $1 ORDER BY position`,
              [r.id],
            )
          ).rows
        : [];
      courses.push({
        slug: r.slug,
        state: r.published_revision_id ? "published" : r.withdrawn_at ? "withdrawn" : "draft",
        publishedAt: r.published_at ? r.published_at.toISOString() : null,
        published,
        draft,
        assessment: a
          ? {
              status: a.status,
              questionsPerAttempt: a.questions_per_attempt,
              passPercent: a.pass_percent,
              questions: questions.map((q) => ({
                kind: q.kind,
                prompt: q.prompt,
                options: q.options,
                explanation: q.explanation,
                lessonId: q.lesson_id,
                difficulty: q.difficulty,
                status: q.status,
                source: q.source,
                image: {
                  url: q.image_url,
                  svg: q.image_svg,
                  alt: q.image_asset_id ? "" : q.image_alt,
                  hadUpload: q.image_asset_id !== null,
                },
              })),
            }
          : null,
      });
    }
    await c.query("COMMIT");
    return { format: "knowledge-courses", version: 1, exportedAt: new Date().toISOString(), courses };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

export function summarizeCourses(bundle: CourseBundle) {
  const a = bundle.courses;
  const by = (s: string) => a.filter((x) => x.state === s).length;
  return {
    exported: a.length,
    published: by("published"),
    withdrawn: by("withdrawn"),
    draft: by("draft"),
    withPendingDraft: a.filter((x) => x.state === "published" && x.draft).length,
    assessments: a.filter((x) => x.assessment).length,
    questions: a.reduce((n, x) => n + (x.assessment?.questions.length ?? 0), 0),
  };
}

export interface CourseSeedCounts {
  inserted: number;
  claimed: number;
  alreadyOwned: number;
  /** Published in the bundle, but seeded as a draft here: a lesson's article isn't published here. */
  leftAsDraft: number;
  /** Lessons left out because their article isn't published here (seed the articles first). */
  lessonsMissing: number;
  questions: number;
  /** Assessment questions whose uploaded image wasn't carried (they are seeded without a picture). */
  imagesDropped: number;
}

/**
 * Seeds `bundle` for the app-auth account with `email`, per course by slug: inserted when missing, claimed when it
 * exists and its owner isn't an app-auth account, left when an app-auth account owns it. Idempotent. Each lesson is
 * pinned to its article's CURRENT published revision here, so seed the articles (seedArticles) first.
 */
export async function seedCourses(p: pg.Pool, bundle: CourseBundle, email: string): Promise<CourseSeedCounts> {
  if (bundle?.format !== "knowledge-courses" || bundle.version !== 1)
    throw new BundleError("not a knowledge-courses v1 bundle");
  const user = (
    await p.query<{ id: string }>("SELECT id FROM app_auth_users WHERE email = $1", [email.trim().toLowerCase()])
  ).rows[0];
  if (!user) throw new BundleError("no Knowledge account has that address yet: register it first, then seed");
  const counts: CourseSeedCounts = {
    inserted: 0,
    claimed: 0,
    alreadyOwned: 0,
    leftAsDraft: 0,
    lessonsMissing: 0,
    questions: 0,
    imagesDropped: 0,
  };
  for (const course of bundle.courses) {
    const c = await p.connect();
    try {
      await c.query("BEGIN");
      const existing = (
        await c.query<{ id: string; app_owned: boolean }>(
          `SELECT c.id, EXISTS (SELECT 1 FROM app_auth_users u WHERE u.id::text = c.owner_subject) AS app_owned
             FROM courses c WHERE c.slug = $1 FOR UPDATE`,
          [course.slug],
        )
      ).rows[0];
      if (existing) {
        if (existing.app_owned) counts.alreadyOwned++;
        else {
          await c.query("UPDATE courses SET owner_subject = $2, updated_at = now() WHERE id = $1", [
            existing.id,
            user.id,
          ]);
          counts.claimed++;
        }
        await c.query("COMMIT");
        continue;
      }
      const first = course.published ?? course.draft;
      if (!first) throw new BundleError(`course ${course.slug} has no text`);

      // Lessons pinned to the article's published revision here; a lesson whose article isn't published is left out.
      const pins = new Map<string, { itemId: string; revisionId: string } | null>();
      const pinOf = async (slug: string) => {
        if (!pins.has(slug)) {
          const r = (
            await c.query<{ id: string; published_revision_id: string }>(
              "SELECT id, published_revision_id FROM content_items WHERE slug = $1 AND published_revision_id IS NOT NULL",
              [slug],
            )
          ).rows[0];
          pins.set(slug, r ? { itemId: r.id, revisionId: r.published_revision_id } : null);
        }
        return pins.get(slug)!;
      };
      let missing = 0;
      const toDraft = async (t: CourseText): Promise<CourseDraft> => {
        const modules: CourseDraft["modules"] = [];
        for (const m of t.modules) {
          const lessons: CourseDraft["modules"][number]["lessons"] = [];
          for (const l of m.lessons) {
            const pin = await pinOf(l.article);
            if (!pin) {
              missing++;
              continue;
            }
            lessons.push({ lessonId: l.lessonId, itemId: pin.itemId, itemRevisionId: pin.revisionId });
          }
          modules.push({ title: m.title, lessons });
        }
        return { title: t.title, summary: t.summary, cover: t.cover, modules, cards: t.cards };
      };

      const id = randomUUID();
      await c.query("INSERT INTO courses (id, owner_subject, slug) VALUES ($1, $2, $3)", [id, user.id, course.slug]);
      const firstDraft = await toDraft(first);
      const firstMissing = missing;
      const firstRevision = await insertRevision(c, id, firstDraft, user.id);
      await c.query("UPDATE courses SET draft_revision_id = $2 WHERE id = $1", [id, firstRevision]);
      await c.query(
        "INSERT INTO course_audit_events (actor, action, course_id, revision_id) VALUES ($1, 'course.created', $2, $3)",
        [`user:${user.id}`, id, firstRevision],
      );
      const hasLessons = firstDraft.modules.some((m) => m.lessons.length > 0);
      if (course.published && (firstMissing > 0 || !hasLessons)) counts.leftAsDraft++;
      else if (course.published) {
        await c.query(
          `UPDATE courses SET published_revision_id = $2, published_at = $3, publication = publication + 1
           WHERE id = $1`,
          [id, firstRevision, course.publishedAt ?? new Date().toISOString()],
        );
        await c.query(
          "INSERT INTO course_audit_events (actor, action, course_id, revision_id) VALUES ($1, 'course.published', $2, $3)",
          [`user:${user.id}`, id, firstRevision],
        );
      } else if (course.state === "withdrawn") {
        await c.query("UPDATE courses SET withdrawn_at = now() WHERE id = $1", [id]);
      }
      if (course.published && course.draft) {
        const pending = await insertRevision(c, id, await toDraft(course.draft), user.id);
        await c.query("UPDATE courses SET draft_revision_id = $2 WHERE id = $1", [id, pending]);
        await c.query(
          "INSERT INTO course_audit_events (actor, action, course_id, revision_id) VALUES ($1, 'course.saved', $2, $3)",
          [`user:${user.id}`, id, pending],
        );
      }
      counts.lessonsMissing += missing;

      const a = course.assessment;
      if (a) {
        // Settings and questions as they are there; learners see an open one only while the course is published.
        await c.query(
          "INSERT INTO assessments (course_id, status, questions_per_attempt, pass_percent) VALUES ($1, $2, $3, $4)",
          [id, a.status, a.questionsPerAttempt, a.passPercent],
        );
        for (const [i, q] of a.questions.entries()) {
          if (q.image.hadUpload) counts.imagesDropped++;
          await c.query(
            `INSERT INTO assessment_questions (id, course_id, position, kind, prompt, options, explanation, lesson_id,
               difficulty, status, source, image_url, image_svg, image_asset_id, image_alt, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL, $14, $15)`,
            [
              randomUUID(),
              id,
              i,
              q.kind,
              q.prompt,
              JSON.stringify(q.options),
              q.explanation,
              q.lessonId,
              q.difficulty,
              q.status,
              q.source,
              q.image.url,
              q.image.svg,
              q.image.url || q.image.svg ? q.image.alt : "",
              user.id,
            ],
          );
          counts.questions++;
        }
      }
      await c.query("COMMIT");
      counts.inserted++;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }
  return counts;
}
