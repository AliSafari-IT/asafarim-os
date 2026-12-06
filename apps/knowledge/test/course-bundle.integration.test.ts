/**
 * Exporting Knowledge's courses (with their assessments) to a bundle and seeding them into an app-auth account on a
 * fresh copy (qa.asafarim.dev), against a real PostgreSQL (KNOWLEDGE_TEST_DATABASE_URL, an admin connection; each run
 * creates and drops its own databases).
 */
import { randomBytes } from "node:crypto";
import { migrate as migrateAppAuth } from "@asafarim/app-auth/migrations";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import manifest from "../platform.app";
import { BundleError, exportArticles, seedArticles } from "../lib/article-bundle";
import { type CourseBundle, exportCourses, seedCourses, summarizeCourses } from "../lib/course-bundle";
import { createArticle, publishRevision } from "../lib/content";
import {
  createCourse,
  editCourse,
  getPublishedCards,
  getPublishedCourse,
  listPublishedCourses,
  publishCourse,
  withdrawCourse,
} from "../lib/courses";
import { migrate } from "../lib/migrations";
import type { Actor } from "../lib/policy";

const ADMIN_URL = process.env.KNOWLEDGE_TEST_DATABASE_URL;
const ROLES = manifest.roles.map((r) => ({ key: r.key, grants: r.grants }));
const OLD: Actor = {
  subject: "old-identity-subject",
  permissions: manifest.roles.find((r) => r.key === "knowledge.editor")!.grants,
};
const ORIGINAL = "2026-07-01T09:00:00.000Z";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

describe.skipIf(!ADMIN_URL)("Knowledge course bundle on PostgreSQL", () => {
  const names = [1, 2].map(() => `knowledge_courses_${randomBytes(5).toString("hex")}`);
  let admin: pg.Client;
  let source: pg.Pool;
  let target: pg.Pool;
  let bundle: CourseBundle;

  async function database(name: string) {
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    pool.on("error", () => undefined); // DROP DATABASE … WITH (FORCE) in afterAll
    const c = await pool.connect();
    try {
      await migrate(c);
    } finally {
      c.release();
    }
    await migrateAppAuth(pool);
    return pool;
  }

  const article = async (slug: string, title: string) => {
    const a = ok(await createArticle(source, OLD, { slug, draft: { title, summary: "", body: `${title} text` } }));
    ok(await publishRevision(source, OLD, { id: a.id, revisionId: a.revisionId }));
  };

  /** A course of the given lessons (article slugs) in one module, by edits, as the studio makes it. */
  async function course(slug: string, title: string, lessons: string[]) {
    const c = ok(await createCourse(source, OLD, { slug, title, summary: `${title} summary` }));
    let rev = c.revisionId;
    const edit = async (e: Parameters<typeof editCourse>[2]["edit"]) => {
      rev = ok(await editCourse(source, OLD, { id: c.id, expectedRevisionId: rev, edit: e })).revisionId;
    };
    await edit({ op: "add_module", title: "Basics" });
    for (const l of lessons) await edit({ op: "add_lesson", module: 0, articleSlug: l });
    return { id: c.id, rev: () => rev, edit };
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    admin.on("error", () => undefined);
    await admin.connect();
    source = await database(names[0]!);
    target = await database(names[1]!);

    await article("intro", "Intro");
    await article("loops", "Loops");
    await article("only-there", "Only there");

    // A published course with a cover, a study card, an assessment and a pending (unpublished) edit.
    const a = await course("energy-forecasting", "Energy Forecasting", ["intro", "loops"]);
    await a.edit({ op: "add_card", front: "What is a baseline?", back: "The simplest honest forecast." });
    await a.edit({ op: "cover", url: "", svg: SVG, alt: "A chart" });
    ok(await publishCourse(source, OLD, { id: a.id, revisionId: a.rev(), publication: 0 }));
    await source.query("UPDATE courses SET published_at = $2 WHERE id = $1", [a.id, ORIGINAL]);
    await a.edit({ op: "meta", title: "Energy Forecasting (new)", summary: "Pending" });
    const lessonId = (
      await source.query<{ lesson_id: string }>(
        "SELECT lesson_id FROM course_lessons WHERE revision_id = $1 ORDER BY position LIMIT 1",
        [a.rev()],
      )
    ).rows[0]!.lesson_id;
    await source.query(
      "INSERT INTO assessments (course_id, status, questions_per_attempt, pass_percent) VALUES ($1, 'open', 3, 80)",
      [a.id],
    );
    for (const [i, prompt] of ["One?", "Two?", "Three?"].entries()) {
      await source.query(
        `INSERT INTO assessment_questions (id, course_id, position, kind, prompt, options, lesson_id, status, created_by)
         VALUES ($1, $2, $3, 'single', $4, $5, $6, 'active', 'old-identity-subject')`,
        [
          `q${i}`,
          a.id,
          i,
          prompt,
          JSON.stringify([
            { id: "a", text: "Yes", correct: true },
            { id: "b", text: "No", correct: false },
          ]),
          i === 0 ? lessonId : null,
        ],
      );
    }
    // A learner's attempt stays behind.
    await source.query(
      `INSERT INTO assessment_attempts (id, course_id, subject, deadline, questions, total, pass_percent)
       VALUES ('att1', $1, 'learner-subject', now() + interval '1 hour', '[]', 3, 80)`,
      [a.id],
    );

    // A published course whose lesson's article won't be on the copy: it lands there as a draft.
    const b = await course("needs-missing", "Needs missing", ["only-there"]);
    ok(await publishCourse(source, OLD, { id: b.id, revisionId: b.rev(), publication: 0 }));

    // A draft course and a withdrawn one.
    await course("draft-course", "Draft course", ["intro"]);
    const d = await course("withdrawn-course", "Withdrawn course", ["loops"]);
    ok(await publishCourse(source, OLD, { id: d.id, revisionId: d.rev(), publication: 0 }));
    ok(await withdrawCourse(source, OLD, { id: d.id, publication: 1 }));
  });

  afterAll(async () => {
    await source?.end();
    await target?.end();
    for (const n of names) await admin?.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`);
    await admin?.end();
  });

  it("exports every course with its texts, lessons by slug, cards, cover and assessment, and no account ids", async () => {
    bundle = await exportCourses(source);
    expect(summarizeCourses(bundle)).toEqual({
      exported: 4,
      published: 2,
      withdrawn: 1,
      draft: 1,
      withPendingDraft: 1,
      assessments: 1,
      questions: 3,
    });
    const e = bundle.courses.find((c) => c.slug === "energy-forecasting")!;
    expect(e).toMatchObject({ state: "published", publishedAt: ORIGINAL });
    expect(e.published?.title).toBe("Energy Forecasting");
    expect(e.draft?.title).toBe("Energy Forecasting (new)");
    expect(e.published?.modules[0]?.lessons.map((l) => l.article)).toEqual(["intro", "loops"]);
    expect(e.published?.cards).toHaveLength(1);
    expect(e.published?.cover.svg).toContain("<svg");
    expect(e.assessment).toMatchObject({ status: "open", questionsPerAttempt: 3, passPercent: 80 });
    const json = JSON.stringify(bundle);
    expect(json).not.toContain("old-identity-subject");
    expect(json).not.toContain("learner-subject");
  });

  it("refuses an address that has no Knowledge account yet", async () => {
    await expect(seedCourses(target, bundle, "nobody@example.com")).rejects.toBeInstanceOf(BundleError);
  });

  it("seeds them on a fresh copy after the articles, published where every lesson is there, then changes nothing", async () => {
    const owner = (
      await target.query<{ id: string }>(
        "INSERT INTO app_auth_users (email, created_at) VALUES ('owner@example.com', now()) RETURNING id",
      )
    ).rows[0]!.id;
    const articles = await exportArticles(source);
    articles.articles = articles.articles.filter((a) => a.slug !== "only-there");
    await seedArticles(target, articles, "owner@example.com", ROLES);

    expect(await seedCourses(target, bundle, " Owner@Example.com ")).toEqual({
      inserted: 4,
      claimed: 0,
      alreadyOwned: 0,
      leftAsDraft: 1,
      lessonsMissing: 1,
      questions: 3,
      imagesDropped: 0,
    });

    const list = await listPublishedCourses(target, {});
    expect(list.items.map((c) => c.slug)).toEqual(["energy-forecasting"]);
    const published = await getPublishedCourse(target, "energy-forecasting");
    expect(published?.title).toBe("Energy Forecasting");
    expect(published?.modules[0]?.lessons.map((l) => l.title)).toEqual(["Intro", "Loops"]);
    expect((await getPublishedCards(target, "energy-forecasting"))?.cards).toHaveLength(1);
    const row = (
      await target.query<{ owner_subject: string; published_at: Date; title: string }>(
        `SELECT c.owner_subject, c.published_at, r.title FROM courses c
           JOIN course_revisions r ON r.id = c.draft_revision_id WHERE c.slug = 'energy-forecasting'`,
      )
    ).rows[0]!;
    expect(row).toMatchObject({ owner_subject: owner, title: "Energy Forecasting (new)" });
    expect(row.published_at.toISOString()).toBe(ORIGINAL);

    const q = await target.query<{ lesson_id: string | null; created_by: string }>(
      `SELECT q.lesson_id, q.created_by FROM assessment_questions q JOIN courses c ON c.id = q.course_id
        WHERE c.slug = 'energy-forecasting' ORDER BY q.position`,
    );
    expect(q.rows).toHaveLength(3);
    expect(q.rows[0]!.lesson_id).toBe(bundle.courses[0]!.published!.modules[0]!.lessons[0]!.lessonId);
    expect(q.rows.every((r) => r.created_by === owner)).toBe(true);
    expect((await target.query("SELECT 1 FROM assessment_attempts")).rowCount).toBe(0);
    const states = (
      await target.query<{ slug: string; published: boolean; withdrawn: boolean }>(
        `SELECT slug, published_revision_id IS NOT NULL AS published, withdrawn_at IS NOT NULL AS withdrawn
           FROM courses ORDER BY slug`,
      )
    ).rows;
    expect(states).toEqual([
      { slug: "draft-course", published: false, withdrawn: false },
      { slug: "energy-forecasting", published: true, withdrawn: false },
      { slug: "needs-missing", published: false, withdrawn: false },
      { slug: "withdrawn-course", published: false, withdrawn: true },
    ]);

    expect(await seedCourses(target, bundle, "owner@example.com")).toMatchObject({ inserted: 0, alreadyOwned: 4 });
  });
});
