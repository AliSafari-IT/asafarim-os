/**
 * Playwright global setup for the real-identity specs: the content they read, written through lib/ exactly as the
 * studio would, by a synthetic seed author who is not an identity account. Idempotent (the orchestrator runs this
 * config twice): nothing is written when the course already exists.
 *
 *   kie2e-lesson-one, kie2e-lesson-two   published articles
 *   kie2e-course                          a published course with both as lessons and an open assessment of four
 *                                         approved questions, three asked per attempt
 */
import pg from "pg";
import { migrateEngagement } from "@asafarim/engagement";
import { NO_IMAGE } from "../lib/assessment-core";
import { changeBank, saveQuestion, updateSettings } from "../lib/assessments";
import { createArticle, publishRevision } from "../lib/content";
import { createCourse, editCourse, getPublishedCourse, publishCourse, type CourseEdit } from "../lib/courses";
import { migrate } from "../lib/migrations";
import type { Actor } from "../lib/policy";

export const COURSE = "kie2e-course";
export const LESSON = "kie2e-lesson-one";
export const SEED_AUTHOR = "kie2e-seed-author";

const author: Actor = {
  subject: SEED_AUTHOR,
  permissions: [
    "knowledge.content.create",
    "knowledge.content.edit.own",
    "knowledge.content.publish.own",
    "knowledge.courses.manage.own",
  ],
};

function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`seed step failed: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

export default async function seed() {
  const url = process.env.KIE2E_KNOWLEDGE_DATABASE_URL;
  if (!url)
    throw new Error("KIE2E_KNOWLEDGE_DATABASE_URL is not set: run these specs through pnpm e2e:knowledge-identity");
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const c = await pool.connect();
    await migrate(c)
      .then(() => migrateEngagement(c))
      .finally(() => c.release());
    if (await getPublishedCourse(pool, COURSE)) return;

    const lessons: [string, string][] = [
      [LESSON, "Real sign-in, lesson one"],
      ["kie2e-lesson-two", "Real sign-in, lesson two"],
    ];
    for (const [slug, title] of lessons) {
      const a = ok(await createArticle(pool, author, { slug, draft: { title, summary: "", body: `About ${title}.` } }));
      ok(await publishRevision(pool, author, { id: a.id, revisionId: a.revisionId }));
    }
    const course = ok(await createCourse(pool, author, { slug: COURSE, title: "Real sign-in", summary: "P2d." }));
    let rev = course.revisionId;
    const edits: CourseEdit[] = [
      { op: "add_module", title: "Basics" },
      { op: "add_lesson", module: 0, articleSlug: LESSON },
      { op: "add_lesson", module: 0, articleSlug: "kie2e-lesson-two" },
    ];
    for (const edit of edits)
      rev = ok(await editCourse(pool, author, { id: course.id, expectedRevisionId: rev, edit })).revisionId;
    ok(await publishCourse(pool, author, { id: course.id, revisionId: rev, publication: 0 }));

    const q = (prompt: string) => ({
      kind: "single" as const,
      prompt,
      options: [
        { id: "o1", text: "Yes", correct: true },
        { id: "o2", text: "No", correct: false },
      ],
      explanation: `About: ${prompt}`,
      lessonId: null,
      difficulty: "medium" as const,
      image: NO_IMAGE,
    });
    let version = 0;
    for (const prompt of [
      "Is the subject stable?",
      "Is the email stored?",
      "Is a grant written at sign-in?",
      "Is the session in Redis?",
    ]) {
      ok(
        await saveQuestion(pool, author, {
          courseId: course.id,
          version,
          questionId: null,
          question: q(prompt),
          status: "active",
        }),
      );
      version += 1;
    }
    ok(await changeBank(pool, author, { courseId: course.id, version, change: { op: "approve_drafts" } }));
    version += 1;
    ok(
      await updateSettings(pool, author, {
        courseId: course.id,
        version,
        status: "open",
        questionsPerAttempt: 3,
        passPercent: 50,
      }),
    );
  } finally {
    await pool.end();
  }
}
