/** A throwaway database with published courses, for the learning, ranking and class tests. */
import { randomBytes } from "node:crypto";
import pg from "pg";
import manifest from "../platform.app";
import { NO_IMAGE, type QuestionInput } from "../lib/assessment-core";
import { getStudioAssessment, saveQuestion, startAttempt, submitAttempt, updateSettings } from "../lib/assessments";
import { createArticle, publishRevision } from "../lib/content";
import { createCourse, editCourse, getPublishedCourse, publishCourse, type CourseEdit } from "../lib/courses";
import { migrate } from "../lib/migrations";
import type { Actor } from "../lib/policy";

export const ADMIN_URL = process.env.KNOWLEDGE_TEST_DATABASE_URL;
const grants = (role: string) => manifest.roles.find((r) => r.key === role)!.grants;
export const alice: Actor = { subject: "alice", permissions: grants("knowledge.author") };
export const bob: Actor = { subject: "bob", permissions: grants("knowledge.author") };
export const erin: Actor = { subject: "erin", permissions: grants("knowledge.editor") };
export const DAY = 24 * 3600_000;

export function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

export async function freshDatabase(prefix: string) {
  const name = `knowledge_${prefix}_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  pool.on("error", () => undefined);
  const c = await pool.connect();
  await migrate(c).finally(() => c.release());
  return {
    pool,
    async drop() {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** Publish a course of one-article lessons: `modules` holds the lesson titles of each module. */
export async function publishTestCourse(
  pool: pg.Pool,
  slug: string,
  modules: string[][],
  cards: string[] = [],
  meta?: { title: string; summary: string },
) {
  const edits: CourseEdit[] = [];
  const articles: string[] = [];
  for (const [m, titles] of modules.entries()) {
    edits.push({ op: "add_module", title: `Module ${m + 1}` });
    for (const [l, title] of titles.entries()) {
      const articleSlug = `${slug}-${m + 1}-${l + 1}`;
      const a = ok(
        await createArticle(pool, alice, {
          slug: articleSlug,
          draft: { title, summary: `Learn ${title}`, body: "Some words to read." },
        }),
      );
      ok(await publishRevision(pool, alice, { id: a.id, revisionId: a.revisionId }));
      articles.push(a.id);
      edits.push({ op: "add_lesson", module: m, articleSlug });
    }
  }
  for (const front of cards) edits.push({ op: "add_card", front, back: "Because." });
  if (meta) edits.push({ op: "meta", ...meta });
  const c = ok(await createCourse(pool, alice, { slug, title: `Course ${slug}` }));
  let rev = c.revisionId;
  for (const edit of edits)
    rev = ok(await editCourse(pool, alice, { id: c.id, expectedRevisionId: rev, edit })).revisionId;
  ok(await publishCourse(pool, alice, { id: c.id, revisionId: rev, publication: 0 }));
  const course = (await getPublishedCourse(pool, slug))!;
  return { id: c.id, slug, articles, lessons: course.modules.flatMap((m) => m.lessons.map((l) => l.lessonId)) };
}

/** Ten single-answer questions; the right option is always "o1". */
export async function openTestAssessment(pool: pg.Pool, course: { id: string; lessons: string[] }, questions = 10) {
  const version = async () => (await getStudioAssessment(pool, alice, course.id))!.settings.version;
  for (let i = 1; i <= questions; i++) {
    const question: QuestionInput = {
      kind: "single",
      prompt: `Question ${i}`,
      options: [1, 2].map((o) => ({ id: `o${o}`, text: `Answer ${o}`, correct: o === 1 })),
      explanation: "Because 1.",
      lessonId: course.lessons[i % course.lessons.length]!,
      difficulty: "medium",
      image: NO_IMAGE,
    };
    ok(
      await saveQuestion(pool, alice, {
        courseId: course.id,
        version: await version(),
        questionId: null,
        question,
        status: "active",
      }),
    );
  }
  ok(
    await updateSettings(pool, alice, {
      courseId: course.id,
      version: await version(),
      status: "open",
      questionsPerAttempt: questions,
      passPercent: 70,
    }),
  );
}

/** Take a course's assessment with exactly `right` right answers, submitted a minute after `at`. */
export async function take(pool: pg.Pool, subject: string, slug: string, right: number, at = new Date()) {
  const { id } = ok(await startAttempt(pool, subject, slug, at));
  const asked = (
    await pool.query<{ questions: { id: string }[] }>("SELECT questions FROM assessment_attempts WHERE id = $1", [id])
  ).rows[0]!.questions;
  const answers = Object.fromEntries(asked.map((q, i) => [q.id, [i < right ? "o1" : "o2"]]));
  ok(await submitAttempt(pool, subject, id, answers, new Date(at.getTime() + 60_000)));
  return id;
}
