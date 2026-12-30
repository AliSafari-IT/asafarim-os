/**
 * What a signed-in learner has done, on the database: where they are in each course, the lessons they marked complete,
 * their study cards' due dates, their weekly goal and the figures on the home page and My learning.
 *
 * Every function takes the learner's own subject, established by the caller from the session, and reads or writes only
 * that subject's rows. Opening a lesson never completes it. Nothing recorded in a browser is ever attached to an
 * account: a shared computer's history may be someone else's.
 */
import type pg from "pg";
import { buildInsights, nextAttemptAt, type AreaInsight, type GradedAttempt } from "./assessment-core";
import { listAvailableAssessments } from "./assessments";
import { orderLessons, type OrderedLesson } from "./course-progress";
import { getPublishedCourse, type CourseCover } from "./courses";
import {
  achievements,
  cleanTimeZone,
  dayIn,
  GOAL,
  longestStreak,
  nextReview,
  resumeAt,
  scoreChange,
  thisWeek,
  weekly,
  type Achievement,
  type Bar,
} from "./learning-core";
import { inATopTen } from "./rankings";
import { streakOf } from "./study-cards";
import { inTransaction } from "./tx";

type Pool = Pick<pg.Pool, "query">;
type TxPool = Pick<pg.Pool, "query" | "connect">;

// ---------------------------------------------------------------------------------------------------------------
// The catalogue: every published course with the lessons a guest may open now

export interface CatalogLesson {
  lessonId: string;
  itemId: string;
  title: string;
  summary: string;
}

export interface CatalogCourse {
  id: string;
  slug: string;
  title: string;
  summary: string;
  cover: CourseCover;
  modules: { title: string; lessons: CatalogLesson[] }[];
  lessons: number;
  /** Reading time of all its lessons. */
  minutes: number;
}

export async function publishedCatalog(pool: Pool): Promise<CatalogCourse[]> {
  const { rows } = await pool.query<{
    id: string;
    slug: string;
    title: string;
    summary: string;
    cover_url: string;
    cover_svg: string;
    cover_alt: string;
    module_position: number;
    module_title: string;
    lesson_id: string;
    item_id: string;
    lesson_title: string;
    lesson_summary: string;
    words: number;
  }>(
    `SELECT c.id, c.slug, cr.title, cr.summary, cr.cover_url,
            CASE WHEN m.position = first_value(m.position) OVER w AND l.position = first_value(l.position) OVER w
                 THEN cr.cover_svg ELSE '' END AS cover_svg,
            cr.cover_alt, m.position AS module_position, m.title AS module_title, l.lesson_id, l.item_id,
            r.title AS lesson_title, r.summary AS lesson_summary,
            coalesce(array_length(regexp_split_to_array(btrim(r.body), '\\s+'), 1), 0) AS words
     FROM courses c JOIN course_revisions cr ON cr.id = c.published_revision_id
     JOIN course_modules m ON m.revision_id = cr.id
     JOIN course_lessons l ON l.revision_id = cr.id AND l.module_position = m.position
     JOIN content_items i ON i.id = l.item_id AND i.published_revision_id IS NOT NULL
     JOIN content_revisions r ON r.id = l.item_revision_id
     WINDOW w AS (PARTITION BY c.id ORDER BY m.position, l.position)
     ORDER BY c.published_at DESC, c.id, m.position, l.position`,
  );
  const out: CatalogCourse[] = [];
  let modulePosition = -1;
  for (const r of rows) {
    let course = out.at(-1);
    if (course?.id !== r.id) {
      course = {
        id: r.id,
        slug: r.slug,
        title: r.title,
        summary: r.summary,
        cover: { url: r.cover_url, svg: r.cover_svg, alt: r.cover_alt },
        modules: [],
        lessons: 0,
        minutes: 0,
      };
      out.push(course);
      modulePosition = -1;
    }
    if (r.module_position !== modulePosition) {
      course!.modules.push({ title: r.module_title, lessons: [] });
      modulePosition = r.module_position;
    }
    course!.modules
      .at(-1)!
      .lessons.push({ lessonId: r.lesson_id, itemId: r.item_id, title: r.lesson_title, summary: r.lesson_summary });
    course!.lessons += 1;
    course!.minutes += Math.max(1, Math.ceil(r.words / 200));
  }
  return out;
}

export interface LessonPlace {
  courseSlug: string;
  courseTitle: string;
  number: number;
  total: number;
  /** The course's first lesson, so a reader who lands in the middle can start at the beginning. */
  startHref: string;
  lessonHref: string;
}

/** Where each of these articles stands in the course it belongs to (the newest, when it is in several), by article id. */
export async function lessonPlaces(pool: Pool, itemIds: readonly string[]): Promise<Map<string, LessonPlace>> {
  if (!itemIds.length) return new Map();
  const { rows } = await pool.query<{
    item_id: string;
    slug: string;
    title: string;
    lesson_id: string;
    first_lesson: string;
    number: number;
    total: number;
  }>(
    `SELECT DISTINCT ON (item_id) * FROM (
       SELECT l.item_id, l.lesson_id, c.id, c.slug, c.published_at, r.title,
              (row_number() OVER w)::int AS number, first_value(l.lesson_id) OVER w AS first_lesson,
              (count(*) OVER (PARTITION BY c.id))::int AS total
       FROM courses c JOIN course_revisions r ON r.id = c.published_revision_id
       JOIN course_lessons l ON l.revision_id = r.id
       JOIN content_items i ON i.id = l.item_id AND i.published_revision_id IS NOT NULL
       WHERE EXISTS (SELECT 1 FROM course_lessons x WHERE x.revision_id = r.id AND x.item_id = ANY($1::text[]))
       WINDOW w AS (PARTITION BY c.id ORDER BY l.module_position, l.position)
     ) places WHERE item_id = ANY($1::text[]) ORDER BY item_id, published_at DESC, id, number`,
    [itemIds],
  );
  return new Map(
    rows.map((r) => [
      r.item_id,
      {
        courseSlug: r.slug,
        courseTitle: r.title,
        number: r.number,
        total: r.total,
        startHref: lessonHref(r.slug, r.first_lesson),
        lessonHref: lessonHref(r.slug, r.lesson_id),
      },
    ]),
  );
}

export const lessonHref = (slug: string, lessonId: string) => `/courses/${slug}/lessons/${lessonId}`;

// ---------------------------------------------------------------------------------------------------------------
// Progress in one course

export interface CourseProgress {
  completed: string[];
  lastOpened: string | null;
}

export async function getCourseProgress(pool: Pool, subject: string, courseId: string): Promise<CourseProgress> {
  const { rows } = await pool.query<{ lesson_id: string; done: boolean }>(
    `SELECT lesson_id, completed_at IS NOT NULL AS done FROM lesson_progress
     WHERE subject = $1 AND course_id = $2 ORDER BY last_opened_at DESC, lesson_id`,
    [subject, courseId],
  );
  return { completed: rows.filter((r) => r.done).map((r) => r.lesson_id), lastOpened: rows[0]?.lesson_id ?? null };
}

/** The published lesson a learner names, or null: progress is only ever kept for a lesson they can open. */
async function visibleLesson(pool: Pool, slug: string, lessonId: string) {
  const course = await getPublishedCourse(pool, slug);
  const lessons = course ? orderLessons(course) : [];
  const at = lessons.findIndex((l) => l.lessonId === lessonId);
  return course && at >= 0 ? { course, next: lessons[at + 1] ?? null } : null;
}

/** Remember that the learner is at this lesson. Never completes it. */
export async function openLesson(pool: Pool, subject: string, slug: string, lessonId: string, now = new Date()) {
  const found = await visibleLesson(pool, slug, lessonId);
  if (!found) return false;
  await pool.query(
    `INSERT INTO lesson_progress (subject, course_id, lesson_id, last_opened_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (subject, course_id, lesson_id)
     DO UPDATE SET last_opened_at = greatest(lesson_progress.last_opened_at, EXCLUDED.last_opened_at)`,
    [subject, found.course.id, lessonId, now],
  );
  return true;
}

/** Mark a lesson complete. Doing it again changes nothing: the first completion's moment is kept. */
export async function completeLesson(
  pool: TxPool,
  subject: string,
  input: { slug: string; lessonId: string; timeZone?: unknown },
  now = new Date(),
): Promise<{ ok: true; first: boolean; next: OrderedLesson | null } | { ok: false }> {
  const found = await visibleLesson(pool, input.slug, input.lessonId);
  if (!found) return { ok: false };
  const first = await inTransaction(pool, async (c) => {
    const { rowCount } = await c.query(
      `INSERT INTO lesson_progress (subject, course_id, lesson_id, last_opened_at, completed_at) VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (subject, course_id, lesson_id) DO UPDATE SET completed_at = EXCLUDED.completed_at
       WHERE lesson_progress.completed_at IS NULL`,
      [subject, found.course.id, input.lessonId, now],
    );
    if (rowCount !== 1) return false;
    // With the completion or not at all: a retry sees the lesson completed and wouldn't add the day.
    await recordStudy(c, subject, input.timeZone, now);
    return true;
  });
  return { ok: true, first, next: found.next };
}

/** Take a completion back (marked by mistake). */
export async function reopenLesson(pool: Pool, subject: string, slug: string, lessonId: string): Promise<boolean> {
  const found = await visibleLesson(pool, slug, lessonId);
  if (!found) return false;
  await pool.query(
    "UPDATE lesson_progress SET completed_at = NULL WHERE subject = $1 AND course_id = $2 AND lesson_id = $3",
    [subject, found.course.id, lessonId],
  );
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Study days, goal and time zone

export interface LearnerSettings {
  weeklyGoal: number | null;
  timeZone: string;
}

export async function getSettings(pool: Pool, subject: string): Promise<LearnerSettings> {
  const row = (
    await pool.query<{ weekly_goal: number | null; timezone: string }>(
      "SELECT weekly_goal, timezone FROM learner_settings WHERE subject = $1",
      [subject],
    )
  ).rows[0];
  return { weeklyGoal: row?.weekly_goal ?? null, timeZone: cleanTimeZone(row?.timezone) };
}

/** The learner did something that counts as study: today, in the time zone their browser reported (kept for next time). */
export async function recordStudy(pool: Pool, subject: string, timeZone: unknown, now = new Date()): Promise<string> {
  let zone = (await getSettings(pool, subject)).timeZone;
  if (typeof timeZone === "string" && timeZone && cleanTimeZone(timeZone) !== zone) {
    zone = cleanTimeZone(timeZone);
    await pool.query(
      `INSERT INTO learner_settings (subject, timezone) VALUES ($1, $2)
       ON CONFLICT (subject) DO UPDATE SET timezone = EXCLUDED.timezone`,
      [subject, zone],
    );
  }
  const day = dayIn(now, zone);
  await pool.query("INSERT INTO study_days (subject, day) VALUES ($1, $2::date) ON CONFLICT DO NOTHING", [
    subject,
    day,
  ]);
  return day;
}

/** Lessons a week, or null for no goal. False when the number isn't one the goal allows. */
export async function setWeeklyGoal(pool: Pool, subject: string, goal: number | null): Promise<boolean> {
  if (goal !== null && (!Number.isInteger(goal) || goal < GOAL.min || goal > GOAL.max)) return false;
  await pool.query(
    `INSERT INTO learner_settings (subject, weekly_goal) VALUES ($1, $2)
     ON CONFLICT (subject) DO UPDATE SET weekly_goal = EXCLUDED.weekly_goal`,
    [subject, goal],
  );
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Study cards

export interface CardMarks {
  known: string[];
  due: string[];
  /** Days studied, for the streak tile. */
  days: string[];
}

export async function getCardMarks(
  pool: Pool,
  subject: string,
  courseId: string,
  now = new Date(),
): Promise<CardMarks> {
  const today = dayIn(now, (await getSettings(pool, subject)).timeZone);
  const [cards, days] = await Promise.all([
    pool.query<{ card_id: string; known: boolean; due: boolean }>(
      "SELECT card_id, known, due_on <= $3::date AS due FROM card_reviews WHERE subject = $1 AND course_id = $2",
      [subject, courseId, today],
    ),
    studyDays(pool, subject),
  ]);
  return {
    known: cards.rows.filter((r) => r.known).map((r) => r.card_id),
    due: cards.rows.filter((r) => r.due).map((r) => r.card_id),
    days,
  };
}

const studyDays = async (pool: Pool, subject: string): Promise<string[]> =>
  (
    await pool.query<{ day: string }>(
      "SELECT to_char(day, 'YYYY-MM-DD') AS day FROM study_days WHERE subject = $1 ORDER BY day",
      [subject],
    )
  ).rows.map((r) => r.day);

/** One card of a published course, marked known or still learning. False when the course doesn't show that card. */
export async function reviewCard(
  pool: TxPool,
  subject: string,
  input: { slug: string; cardId: string; known: boolean; timeZone?: unknown },
  now = new Date(),
): Promise<boolean> {
  const card = (
    await pool.query<{ course_id: string }>(
      `SELECT c.id AS course_id FROM courses c JOIN course_cards k ON k.revision_id = c.published_revision_id
       WHERE c.slug = $1 AND k.card_id = $2`,
      [input.slug, input.cardId],
    )
  ).rows[0];
  if (!card) return false;
  await inTransaction(pool, async (c) => {
    // One learner's marks of one card one at a time (also its first): the next box follows from the one before.
    await c.query("SELECT pg_advisory_xact_lock(hashtext('knowledge.card:' || $1 || ':' || $2 || ':' || $3))", [
      subject,
      card.course_id,
      input.cardId,
    ]);
    const today = await recordStudy(c, subject, input.timeZone, now);
    const before = (
      await c.query<{ box: number; due_on: string }>(
        `SELECT box, to_char(due_on, 'YYYY-MM-DD') AS due_on FROM card_reviews
         WHERE subject = $1 AND course_id = $2 AND card_id = $3`,
        [subject, card.course_id, input.cardId],
      )
    ).rows[0];
    const next = nextReview(before ? { box: before.box, dueOn: before.due_on } : null, input.known, today);
    await c.query(
      `INSERT INTO card_reviews (subject, course_id, card_id, box, known, due_on, reviewed_at)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7)
       ON CONFLICT (subject, course_id, card_id) DO UPDATE
         SET box = EXCLUDED.box, known = EXCLUDED.known, due_on = EXCLUDED.due_on, reviewed_at = EXCLUDED.reviewed_at`,
      [subject, card.course_id, input.cardId, next.box, input.known, next.dueOn, now],
    );
  });
  return true;
}

/** Forget a course's card marks. */
export async function resetCards(pool: Pool, subject: string, slug: string): Promise<void> {
  await pool.query(
    "DELETE FROM card_reviews WHERE subject = $1 AND course_id = (SELECT id FROM courses WHERE slug = $2)",
    [subject, slug],
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The dashboard

export interface MyCourse {
  slug: string;
  title: string;
  cover: CourseCover;
  completed: number;
  total: number;
  percent: number;
  /** Null when every lesson is complete. */
  next: { href: string; title: string; summary: string; number: number } | null;
}

export interface Revisit {
  courseSlug: string;
  courseTitle: string;
  area: AreaInsight;
}

export interface MyScore {
  slug: string;
  title: string;
  best: number;
  scores: { at: string; score: number }[];
  change: string | null;
  passed: boolean;
  /** When the next attempt may start, while the retake lock holds. */
  nextAttemptAt: string | null;
}

export interface Dashboard {
  /** Courses the learner opened a lesson of, most recent first. */
  courses: MyCourse[];
  lessonsCompleted: number;
  streak: number;
  studiedToday: boolean;
  daysSinceStudy: number | null;
  goal: number | null;
  week: Bar[];
  weeks: Bar[];
  cardsDue: number;
  /** The course with the most cards due, whether or not a lesson of it was opened. */
  review: { slug: string; title: string } | null;
  revisit: Revisit[];
  scores: MyScore[];
  /** Open assessments of completed courses the learner may start now and hasn't passed. */
  readyToAssess: { slug: string; title: string }[];
  achievements: Achievement[];
  /** Articles of the lessons completed, for the recommendations (lib/recommend.ts). */
  completedItems: string[];
}

export async function getDashboard(
  pool: Pool,
  subject: string,
  catalog: readonly CatalogCourse[],
  now = new Date(),
): Promise<Dashboard> {
  const settings = await getSettings(pool, subject);
  const today = dayIn(now, settings.timeZone);
  const [progress, days, due, attempts, projects, open, topTen] = await Promise.all([
    pool.query<{ course_id: string; lesson_id: string; completed_at: Date | null }>(
      `SELECT course_id, lesson_id, completed_at FROM lesson_progress WHERE subject = $1
       ORDER BY last_opened_at DESC, lesson_id`,
      [subject],
    ),
    studyDays(pool, subject),
    // Due cards the published courses still show.
    pool.query<{ slug: string; title: string; n: number }>(
      `SELECT c.slug, r.title, count(*)::int AS n FROM card_reviews v JOIN courses c ON c.id = v.course_id
       JOIN course_revisions r ON r.id = c.published_revision_id
       JOIN course_cards k ON k.revision_id = c.published_revision_id AND k.card_id = v.card_id
       WHERE v.subject = $1 AND v.due_on <= $2::date GROUP BY c.slug, r.title ORDER BY n DESC, c.slug`,
      [subject, today],
    ),
    pool.query<{
      id: string;
      course_id: string;
      submitted_at: Date;
      score: number;
      pass_percent: number;
      expired: boolean;
      questions: GradedAttempt["questions"];
      answers: GradedAttempt["answers"] | null;
    }>(
      `SELECT * FROM (
         SELECT id, course_id, submitted_at, score, pass_percent, expired, questions, answers FROM assessment_attempts
         WHERE subject = $1 AND submitted_at IS NOT NULL ORDER BY submitted_at DESC LIMIT 200) recent
       ORDER BY submitted_at`,
      [subject],
    ),
    pool.query<{ course_id: string }>(
      `SELECT DISTINCT pc.course_id FROM learning_path_courses pc JOIN learning_paths p ON p.id = pc.path_id
       WHERE p.published AND p.kind = 'project'`,
    ),
    listAvailableAssessments(pool),
    inATopTen(pool, subject),
  ]);

  const byId = new Map(catalog.map((c) => [c.id, c]));
  const rowsByCourse = new Map<string, typeof progress.rows>();
  for (const r of progress.rows) rowsByCourse.set(r.course_id, [...(rowsByCourse.get(r.course_id) ?? []), r]);

  const courses: MyCourse[] = [];
  const completedItems: string[] = [];
  const finished = new Set<string>();
  for (const [courseId, rows] of rowsByCourse) {
    const c = byId.get(courseId);
    if (!c) continue; // Withdrawn: the history stays, there is nothing to open.
    const lessons = orderLessons(c);
    const all = c.modules.flatMap((m) => m.lessons);
    const done = new Set(rows.filter((r) => r.completed_at).map((r) => r.lesson_id));
    const current = all.filter((l) => done.has(l.lessonId));
    completedItems.push(...current.map((l) => l.itemId));
    if (current.length === all.length) finished.add(courseId);
    const next = resumeAt(lessons, done, rows[0]!.lesson_id);
    courses.push({
      slug: c.slug,
      title: c.title,
      cover: c.cover,
      completed: current.length,
      total: all.length,
      percent: Math.round((current.length / all.length) * 100),
      next: next
        ? {
            href: lessonHref(c.slug, next.lessonId),
            title: next.title,
            summary: all.find((l) => l.lessonId === next.lessonId)!.summary,
            number: next.number,
          }
        : null,
    });
  }

  const scores: MyScore[] = [];
  const revisit: Revisit[] = [];
  const passed = new Set<string>();
  const attemptsByCourse = new Map<string, typeof attempts.rows>();
  for (const a of attempts.rows) attemptsByCourse.set(a.course_id, [...(attemptsByCourse.get(a.course_id) ?? []), a]);
  for (const [courseId, list] of attemptsByCourse) {
    if (list.some((a) => !a.expired && a.score >= a.pass_percent)) passed.add(courseId);
    const c = byId.get(courseId);
    if (!c) continue;
    const until = nextAttemptAt(list.at(-1)!.submitted_at);
    scores.push({
      slug: c.slug,
      title: c.title,
      best: Math.max(...list.map((a) => a.score)),
      scores: list.map((a) => ({ at: a.submitted_at.toISOString(), score: a.score })),
      change: scoreChange(list.map((a) => a.score)),
      passed: passed.has(courseId),
      nextAttemptAt: until > now ? until.toISOString() : null,
    });
    const visible = new Set(c.modules.flatMap((m) => m.lessons.map((l) => l.lessonId)));
    const insights = buildInsights(
      list.map((a) => ({
        id: a.id,
        submittedAt: a.submitted_at,
        score: a.score,
        questions: a.questions,
        answers: a.answers ?? {},
      })),
    );
    for (const area of insights.focus)
      if (area.lessonId && visible.has(area.lessonId)) revisit.push({ courseSlug: c.slug, courseTitle: c.title, area });
  }
  revisit.sort((a, b) => a.area.mastery - b.area.mastery);
  scores.sort((a, b) => b.scores.at(-1)!.at.localeCompare(a.scores.at(-1)!.at));

  const mastered = [...finished].filter((id) => passed.has(id));
  const projectIds = new Set(projects.rows.map((r) => r.course_id));
  const completedOn = progress.rows.flatMap((r) => (r.completed_at ? [dayIn(r.completed_at, settings.timeZone)] : []));
  const valid = attempts.rows.filter((a) => !a.expired).map((a) => a.score);
  const lastDay = days.at(-1);
  const scoreBySlug = new Map(scores.map((s) => [s.slug, s]));
  return {
    courses,
    lessonsCompleted: completedOn.length,
    streak: streakOf(days, today),
    studiedToday: lastDay === today,
    daysSinceStudy: lastDay ? Math.max(0, Math.round((Date.parse(today) - Date.parse(lastDay)) / 86_400_000)) : null,
    goal: settings.weeklyGoal,
    week: thisWeek(completedOn, today),
    weeks: weekly(completedOn, today),
    cardsDue: due.rows.reduce((n, r) => n + r.n, 0),
    review: due.rows[0] ? { slug: due.rows[0].slug, title: due.rows[0].title } : null,
    revisit: revisit.slice(0, 4),
    scores,
    readyToAssess: open
      .filter((o) => {
        const c = catalog.find((x) => x.slug === o.slug);
        const s = scoreBySlug.get(o.slug);
        return c && finished.has(c.id) && !passed.has(c.id) && !s?.nextAttemptAt;
      })
      .map((o) => ({ slug: o.slug, title: o.title })),
    achievements: achievements({
      lessonsCompleted: completedOn.length,
      longestStreak: longestStreak(days),
      bestScore: valid.length ? Math.max(...valid) : null,
      coursesMastered: mastered.length,
      topTen,
      projectsMastered: mastered.filter((id) => projectIds.has(id)).length,
    }),
    completedItems,
  };
}
