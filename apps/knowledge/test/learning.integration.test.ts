/** Saved progress, study cards, goals and learning paths on a real PostgreSQL (#519). */
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withdrawArticle } from "../lib/content";
import { withdrawCourse, getStudioCourse, getPublishedCards } from "../lib/courses";
import {
  completeLesson,
  getCardMarks,
  getCourseProgress,
  getDashboard,
  lessonPlaces,
  openLesson,
  publishedCatalog,
  reopenLesson,
  reviewCard,
  setWeeklyGoal,
} from "../lib/learning";
import { deletePath, listPaths, listStudioPaths, savePath, type PathInput } from "../lib/paths";
import { SEED_PATHS, seedLearningPaths } from "../lib/path-seed";
import { nextCourses, relatedArticles } from "../lib/recommend";
import {
  ADMIN_URL,
  alice,
  DAY,
  erin,
  freshDatabase,
  ok,
  openTestAssessment,
  publishTestCourse,
  take,
} from "./learning-fixture";

describe.skipIf(!ADMIN_URL)("learning on PostgreSQL", () => {
  let pool: pg.Pool;
  let drop: () => Promise<void>;
  let course: Awaited<ReturnType<typeof publishTestCourse>>;
  let second: Awaited<ReturnType<typeof publishTestCourse>>;
  const now = new Date("2026-12-30T12:00:00Z"); // A Wednesday.
  const dashboard = async (subject: string, at = now) => getDashboard(pool, subject, await publishedCatalog(pool), at);
  const complete = (subject: string, i: number, at = now, timeZone?: string) =>
    completeLesson(pool, subject, { slug: course.slug, lessonId: course.lessons[i]!, timeZone }, at);

  beforeAll(async () => {
    ({ pool, drop } = await freshDatabase("learning"));
    course = await publishTestCourse(pool, "basics", [["One", "Two"], ["Three"]], ["Q1", "Q2"]);
    second = await publishTestCourse(pool, "advanced", [["Four"]]);
    await openTestAssessment(pool, course);
  });
  afterAll(async () => drop?.());

  it("starts empty for a first visit", async () => {
    const d = await dashboard("new");
    expect(d).toMatchObject({
      courses: [],
      lessonsCompleted: 0,
      streak: 0,
      daysSinceStudy: null,
      goal: null,
      scores: [],
    });
    expect(d.week.every((b) => b.count === 0)).toBe(true);
  });

  it("opening a lesson remembers the place and completes nothing", async () => {
    expect(await openLesson(pool, "opener", course.slug, course.lessons[1]!, now)).toBe(true);
    expect(await getCourseProgress(pool, "opener", course.id)).toEqual({
      completed: [],
      lastOpened: course.lessons[1],
    });
    const d = await dashboard("opener");
    expect(d.courses[0]).toMatchObject({ completed: 0, total: 3, next: { title: "Two", number: 2 } });
    expect(d.lessonsCompleted).toBe(0);
    expect(d.streak).toBe(0);
  });

  it("completes a lesson once however often it is sent, and resumes from the server anywhere", async () => {
    const [a, b] = await Promise.all([complete("lena", 0), complete("lena", 0)]);
    expect([ok(a).first, ok(b).first].sort()).toEqual([false, true]);
    expect(ok(a).next?.title).toBe("Two");
    expect(ok(await complete("lena", 0, new Date(now.getTime() + DAY))).first).toBe(false);
    const d = await dashboard("lena");
    expect(d.lessonsCompleted).toBe(1);
    expect(d.week.map((x) => x.count)).toEqual([0, 0, 1, 0, 0, 0, 0]);
    expect(d.courses[0]).toMatchObject({ completed: 1, percent: 33, next: { number: 2, summary: "Learn Two" } });
    expect(d.streak).toBe(1);
  });

  it("keeps each account to its own rows", async () => {
    expect((await getCourseProgress(pool, "someone-else", course.id)).completed).toEqual([]);
    await reopenLesson(pool, "someone-else", course.slug, course.lessons[0]!);
    expect((await getCourseProgress(pool, "lena", course.id)).completed).toEqual([course.lessons[0]]);
  });

  it("refuses a lesson of another course, or an unknown one", async () => {
    expect((await completeLesson(pool, "lena", { slug: course.slug, lessonId: second.lessons[0]! })).ok).toBe(false);
    expect((await completeLesson(pool, "lena", { slug: "nope", lessonId: course.lessons[0]! })).ok).toBe(false);
    expect(await openLesson(pool, "lena", course.slug, second.lessons[0]!)).toBe(false);
  });

  it("offers the assessment after the last lesson, then locks a retake and names lessons to revisit", async () => {
    for (const i of [0, 1, 2]) await complete("fin", i);
    let d = await dashboard("fin");
    expect(d.courses[0]!.next).toBeNull();
    expect(d.readyToAssess.map((r) => r.slug)).toEqual(["basics"]);
    await take(pool, "fin", "basics", 5, now);
    d = await dashboard("fin", new Date(now.getTime() + DAY));
    expect(d.readyToAssess).toEqual([]);
    expect(d.scores[0]).toMatchObject({ best: 50, passed: false });
    expect(d.scores[0]!.nextAttemptAt).not.toBeNull();
    expect(d.revisit.length).toBeGreaterThan(0);
    expect(d.achievements.find((a) => a.key === "master")!.earned).toBe(false);
    // After the cooldown.
    d = await dashboard("fin", new Date(now.getTime() + 4 * DAY));
    expect(d.readyToAssess.map((r) => r.slug)).toEqual(["basics"]);
    expect(d.scores[0]!.nextAttemptAt).toBeNull();
    await take(pool, "fin", "basics", 9, new Date(now.getTime() + 4 * DAY));
    d = await dashboard("fin", new Date(now.getTime() + 5 * DAY));
    expect(d.scores[0]!.change).toBe("Your score improved from 50% to 90%. Keep going!");
    expect(d.achievements.filter((a) => a.earned).map((a) => a.key)).toEqual(
      expect.arrayContaining(["high-achiever", "master"]),
    );
  });

  it("schedules cards on the server and counts what is due", async () => {
    const cards = (await getPublishedCards(pool, course.slug))!.cards.map((c) => c.cardId);
    expect(await reviewCard(pool, "carl", { slug: course.slug, cardId: cards[0]!, known: true }, now)).toBe(true);
    expect(await reviewCard(pool, "carl", { slug: course.slug, cardId: cards[1]!, known: false }, now)).toBe(true);
    expect(await reviewCard(pool, "carl", { slug: course.slug, cardId: "nope", known: true }, now)).toBe(false);
    expect(await getCardMarks(pool, "carl", course.id, now)).toEqual({
      known: [cards[0]],
      due: [cards[1]],
      days: ["2026-12-30"],
    });
    expect((await dashboard("carl", new Date(now.getTime() + DAY))).cardsDue).toBe(2);
  });

  it("offers the review also when no lesson was opened", async () => {
    const d = await dashboard("carl", new Date(now.getTime() + DAY));
    expect(d.courses).toEqual([]);
    expect(d.review).toEqual({ slug: course.slug, title: "Course basics" });
  });

  it("takes marks of one card one after the other", async () => {
    const card = (await getPublishedCards(pool, course.slug))!.cards[0]!.cardId;
    const mark = (known: boolean, at = now) => reviewCard(pool, "fast", { slug: course.slug, cardId: card, known }, at);
    for (const days of [0, 1, 4]) await mark(true, new Date(now.getTime() + days * DAY));
    const later = new Date(now.getTime() + 11 * DAY);
    await Promise.all([mark(true, later), mark(false, later), mark(true, later)]);
    // Whatever the order, a "still learning" among them leaves the first box or none: never the old, later one.
    const { rows } = await pool.query("SELECT box FROM card_reviews WHERE subject = 'fast'");
    expect(rows).toHaveLength(1);
    expect(rows[0].box).toBeLessThanOrEqual(1);
  });

  it("saves a completion and its study day together or not at all", async () => {
    await pool.query("ALTER TABLE study_days ADD CONSTRAINT broken CHECK (subject <> 'unlucky')");
    await expect(complete("unlucky", 0)).rejects.toThrow();
    await pool.query("ALTER TABLE study_days DROP CONSTRAINT broken");
    expect((await getCourseProgress(pool, "unlucky", course.id)).completed).toEqual([]);
    expect(await complete("unlucky", 0)).toMatchObject({ ok: true, first: true });
    expect((await dashboard("unlucky")).streak).toBe(1);
  });

  it("follows the newest attempts, however many there are", async () => {
    await pool.query(
      `INSERT INTO assessment_attempts (id, course_id, subject, started_at, deadline, questions, total, pass_percent, submitted_at, answers, points, correct, score)
       SELECT 'many-' || g, $1, 'many', t, t, '[]', 10, 70, t, '{}', 0, 0, CASE WHEN g = 201 THEN 100 ELSE 10 END
       FROM generate_series(1, 201) g, LATERAL (SELECT timestamptz '2025-01-01' + g * interval '3 days' AS t) x`,
      [course.id],
    );
    const [s] = (await dashboard("many")).scores;
    expect(s).toMatchObject({ best: 100, passed: true });
    expect(s!.scores.at(-1)!.score).toBe(100);
  });

  it("keeps a goal the learner chose, and only a sensible one", async () => {
    expect(await setWeeklyGoal(pool, "goal", 5)).toBe(true);
    for (const bad of [0, 21, 1.5, NaN]) expect(await setWeeklyGoal(pool, "goal", bad)).toBe(false);
    expect((await dashboard("goal")).goal).toBe(5);
    expect(await setWeeklyGoal(pool, "goal", null)).toBe(true);
    expect((await dashboard("goal")).goal).toBeNull();
  });

  it("counts a late evening on the learner's own day", async () => {
    await complete("tz", 0, new Date("2026-12-29T23:30:00Z"), "Europe/Brussels");
    expect((await dashboard("tz")).week.map((b) => b.count)).toEqual([0, 0, 1, 0, 0, 0, 0]);
  });

  describe("learning paths", () => {
    const input = (over: Partial<PathInput> = {}): PathInput => ({
      id: null,
      slug: "start",
      title: "Start here",
      outcome: "Know the basics.",
      prerequisites: "",
      level: "beginner",
      kind: "guided",
      position: 0,
      published: true,
      courseIds: [course.id, second.id],
      ...over,
    });
    it("gives one of two editors the address", async () => {
      const both = await Promise.all(
        [1, 2].map(() => savePath(pool, erin, input({ slug: "raced", courseIds: [course.id] }))),
      );
      expect(both.filter((r) => r.ok)).toHaveLength(1);
      expect(both.find((r) => !r.ok)).toEqual({ ok: false, error: "slug_taken" });
      ok(await deletePath(pool, erin, ok(both.find((r) => r.ok)!).id).then((d) => ({ ok: d })));
    });

    it("only whoever manages every course edits them", async () => {
      expect(await savePath(pool, alice, input())).toEqual({ ok: false, error: "forbidden" });
      expect(await listStudioPaths(pool, alice)).toEqual([]);
      const { id } = ok(await savePath(pool, erin, input()));
      expect(await savePath(pool, erin, input())).toEqual({ ok: false, error: "slug_taken" });
      expect(await savePath(pool, erin, input({ slug: "x", courseIds: [] }))).toEqual({
        ok: false,
        error: "no_courses",
      });
      expect(await savePath(pool, erin, input({ slug: "x", courseIds: ["?"] }))).toEqual({
        ok: false,
        error: "unknown_course",
      });
      expect(await savePath(pool, erin, input({ slug: "x", level: "guru" }))).toEqual({ ok: false, error: "invalid" });
      ok(await savePath(pool, erin, input({ id, title: "Start  here now", courseIds: [second.id, course.id] })));
      expect((await listStudioPaths(pool, erin))[0]).toMatchObject({
        title: "Start here now",
        courseIds: [second.id, course.id],
      });
      ok(await savePath(pool, erin, input({ id })));
      expect(await deletePath(pool, alice, id)).toBe(false);
    });
    it("shows real lesson counts and recommends the next course, with the reason", async () => {
      const paths = await listPaths(pool, await publishedCatalog(pool));
      expect(paths[0]).toMatchObject({ slug: "start", lessons: 4, minutes: 4 });
      const rec = nextCourses(paths, await dashboard("lena"));
      expect(rec[0]).toMatchObject({ href: "/courses/advanced", why: "Next after Course basics in “Start here”" });
      expect(nextCourses(paths, await dashboard("new"))[0]!.href).toBe("/courses/basics");
      expect(await relatedArticles(pool, [])).toEqual([]);
    });
    it("seeds a path only when all its courses are published", async () => {
      await publishTestCourse(pool, "ai-engineering", [["Assistant"]]);
      const c = await pool.connect();
      await seedLearningPaths(c).finally(() => c.release());
      const slugs = (await listStudioPaths(pool, erin)).map((p) => p.slug);
      expect(slugs).toContain("build-an-ai-assistant");
      expect(slugs).not.toContain(SEED_PATHS[0].slug);
    });
  });

  it("says where an article stands in its course", async () => {
    const place = (await lessonPlaces(pool, [course.articles[2]!, "unknown"])).get(course.articles[2]!);
    expect(place).toMatchObject({ number: 3, total: 3, courseSlug: "basics" });
    expect(place!.startHref).toBe(`/courses/basics/lessons/${course.lessons[0]}`);
  });

  it("counts completion out of the lessons public now, and forgets nothing", async () => {
    await complete("late", 0);
    await complete("late", 2);
    ok(await withdrawArticle(pool, alice, { id: course.articles[2]! }));
    expect((await dashboard("late")).courses[0]).toMatchObject({ completed: 1, total: 2, next: { title: "Two" } });
    const publication = (await getStudioCourse(pool, alice, second.id))!.publication;
    await completeLesson(pool, "late", { slug: second.slug, lessonId: second.lessons[0]! }, now);
    ok(await withdrawCourse(pool, alice, { id: second.id, publication }));
    expect((await dashboard("late")).courses.map((c) => c.slug)).toEqual(["basics"]);
  });
});
