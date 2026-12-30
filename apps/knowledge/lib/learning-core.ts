/**
 * Learning progress, the pure part: when a study card comes back, streaks, weeks, the milestones and the words that go
 * with them. No database, so the rules the server applies are unit-tested directly. Days are "YYYY-MM-DD" in the
 * learner's own time zone.
 */
import type { CourseShape, OrderedLesson } from "./course-progress";
import { orderLessons } from "./course-progress";

export const GOAL = { min: 1, max: 20, suggested: 3 } as const;

/** An IANA time zone this server knows, else UTC. The browser sends it; it only decides which day something counts for. */
export function cleanTimeZone(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw.length > 64) return "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: raw });
    return raw;
  } catch {
    return "UTC";
  }
}

/** The calendar day of a moment in a time zone. */
export function dayIn(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: cleanTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year").padStart(4, "0")}-${get("month")}-${get("day")}`;
}

const DAY_MS = 86_400_000;
const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);

export const addDays = (day: string, n: number) => new Date(utc(day) + n * DAY_MS).toISOString().slice(0, 10);

/** The Monday of a day's week. */
export const weekStart = (day: string) => addDays(day, -((new Date(utc(day)).getUTCDay() + 6) % 7));

/** Days until a card known once, twice, … in a row comes back. A card still being learned is due again the same day. */
export const REVIEW_DAYS = [0, 1, 3, 7, 14, 30] as const;

/** The review after this one. Marking a card known again before it is due doesn't push it further away. */
export function nextReview(
  previous: { box: number; dueOn: string } | null,
  known: boolean,
  today: string,
): { box: number; dueOn: string } {
  if (!known) return { box: 0, dueOn: today };
  if (previous && previous.box > 0 && previous.dueOn > today) return previous;
  const box = Math.min((previous?.box ?? 0) + 1, REVIEW_DAYS.length - 1);
  return { box, dueOn: addDays(today, REVIEW_DAYS[box]!) };
}

/** The longest run of consecutive days. */
export function longestStreak(days: readonly string[]): number {
  let best = 0;
  let run = 0;
  let previous = "";
  for (const day of [...new Set(days)].sort()) {
    run = previous && addDays(previous, 1) === day ? run + 1 : 1;
    best = Math.max(best, run);
    previous = day;
  }
  return best;
}

export interface Bar {
  /** The day, or the Monday the week starts on. */
  from: string;
  count: number;
}

/** Lessons completed on each day of the week `today` is in, Monday first. */
export function thisWeek(completedOn: readonly string[], today: string): Bar[] {
  const monday = weekStart(today);
  return Array.from({ length: 7 }, (_, i) => {
    const from = addDays(monday, i);
    return { from, count: completedOn.filter((d) => d === from).length };
  });
}

/** Lessons completed in each of the last `weeks` weeks, oldest first, empty weeks included. */
export function weekly(completedOn: readonly string[], today: string, weeks = 8): Bar[] {
  const monday = weekStart(today);
  return Array.from({ length: weeks }, (_, i) => {
    const from = addDays(monday, (i - weeks + 1) * 7);
    return { from, count: completedOn.filter((d) => weekStart(d) === from).length };
  });
}

/** Where to go on: the lesson last opened if it isn't completed, else the next one that isn't, wrapping round. */
export function resumeAt(
  lessons: readonly OrderedLesson[],
  completed: ReadonlySet<string>,
  lastOpened: string | null,
): OrderedLesson | null {
  const at = lessons.findIndex((l) => l.lessonId === lastOpened);
  const fromHere = at < 0 ? lessons : [...lessons.slice(at), ...lessons.slice(0, at)];
  return fromHere.find((l) => !completed.has(l.lessonId)) ?? null;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n === 1 ? "One" : n === 2 ? "Two" : n} ${n === 1 ? one : many}`;

/** What is left, said specifically: in this module first, then in the course. Null when there is nothing to say yet. */
export function milestone(course: CourseShape, completed: ReadonlySet<string>, lessonId?: string): string | null {
  const lessons = orderLessons(course);
  const left = lessons.filter((l) => !completed.has(l.lessonId));
  if (!lessons.length || left.length === lessons.length) return null;
  if (!left.length) return "You have completed every lesson in this course.";
  const here = lessons.find((l) => l.lessonId === lessonId);
  if (here) {
    const inModule = left.filter((l) => l.module === here.module).length;
    if (inModule === 0)
      return `Module ${here.module} is complete. ${plural(left.length, "lesson")} left in the course.`;
    if (inModule <= 2) return `${plural(inModule, "lesson")} left in this module.`;
  }
  return `${plural(left.length, "lesson")} left in this course.`;
}

export interface AchievementFacts {
  lessonsCompleted: number;
  longestStreak: number;
  /** Best server-graded score of an attempt submitted in time; null without one. */
  bestScore: number | null;
  /** Courses with every current lesson completed and the assessment passed. */
  coursesMastered: number;
  /** Of those, courses that a published project path contains. */
  projectsMastered: number;
  /** In the first ten ranks of a course ranking they joined, now. */
  topTen: boolean;
}

export interface Achievement {
  key: string;
  icon: string;
  name: string;
  how: string;
  earned: boolean;
  /** Toward a counted one, e.g. "4 of 10"; null once earned or when it isn't counted. */
  progress: string | null;
}

/** The milestones, from facts in the database: nothing is stored, so none can be earned by a click or drift. */
export function achievements(f: AchievementFacts): Achievement[] {
  const counted = (key: string, icon: string, name: string, how: string, have: number, need: number): Achievement => ({
    key,
    icon,
    name,
    how,
    earned: have >= need,
    progress: have >= need || need === 1 ? null : `${have} of ${need}`,
  });
  return [
    counted("first-step", "🌱", "First Step", "Complete your first lesson", f.lessonsCompleted, 1),
    counted("consistent", "🔥", "Consistent Learner", "Study seven days in a row", f.longestStreak, 7),
    counted("explorer", "📚", "Knowledge Explorer", "Complete ten lessons", f.lessonsCompleted, 10),
    {
      key: "high-achiever",
      icon: "🎯",
      name: "High Achiever",
      how: "Score at least 90% in an assessment",
      earned: (f.bestScore ?? 0) >= 90,
      progress: f.bestScore !== null && f.bestScore < 90 ? `best so far ${f.bestScore}%` : null,
    },
    counted("master", "🧠", "Course Master", "Complete a course and pass its assessment", f.coursesMastered, 1),
    counted(
      "builder",
      "🚀",
      "Project Builder",
      "Complete a project path's course and pass its assessment",
      f.projectsMastered,
      1,
    ),
    counted("top", "🏆", "Top Learner", "Be in the top ten of a course ranking you joined", f.topTen ? 1 : 0, 1),
  ];
}

/** The line under "Welcome": specific, and gentle after a break. */
export function encouragement(o: {
  daysSinceStudy: number | null;
  streak: number;
  next: { courseTitle: string; left: number } | null;
}): string {
  if (o.daysSinceStudy !== null && o.daysSinceStudy >= 7)
    return "Good to see you again. Pick up where you left off: one lesson is a fine start.";
  if (o.next && o.next.left <= 3 && o.next.left > 0)
    return `You are only ${o.next.left === 1 ? "one lesson" : `${o.next.left} lessons`} away from completing ${o.next.courseTitle}.`;
  if (o.streak >= 2) return `${o.streak} days in a row. Keep it going at your own pace.`;
  return o.next ? "Let's pick up where you left off." : "Choose what to learn next.";
}

/** How the latest score compares with the one before; null without two scores. */
export function scoreChange(scores: readonly number[]): string | null {
  const latest = scores.at(-1);
  const before = scores.at(-2);
  if (latest === undefined || before === undefined) return null;
  if (latest > before) return `Your score improved from ${before}% to ${latest}%. Keep going!`;
  if (latest === before) return `You scored ${latest}% again, the same as last time.`;
  return `You scored ${latest}%, after ${before}% last time. The lessons under “Study next” are the place to start.`;
}
