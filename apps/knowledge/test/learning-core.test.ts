import { describe, expect, it } from "vitest";
import type { CourseShape } from "../lib/course-progress";
import {
  achievements,
  cleanTimeZone,
  dayIn,
  encouragement,
  longestStreak,
  milestone,
  nextReview,
  resumeAt,
  scoreChange,
  thisWeek,
  weekly,
} from "../lib/learning-core";
import { orderLessons } from "../lib/course-progress";

const course: CourseShape = {
  modules: [
    { title: "One", lessons: ["a", "b", "c"].map((lessonId) => ({ lessonId, title: lessonId })) },
    { title: "Two", lessons: ["d", "e", "f"].map((lessonId) => ({ lessonId, title: lessonId })) },
  ],
};
const lessons = orderLessons(course);
const done = (...ids: string[]) => new Set(ids);

describe("days and weeks", () => {
  it("counts a moment on the learner's own calendar day", () => {
    const at = new Date("2026-03-01T23:30:00Z");
    expect(dayIn(at, "UTC")).toBe("2026-03-01");
    expect(dayIn(at, "Europe/Brussels")).toBe("2026-03-02");
    expect(dayIn(at, "Not/AZone")).toBe("2026-03-01");
    expect(cleanTimeZone("<script>")).toBe("UTC");
  });
  it("starts the week on Monday and keeps empty days and weeks", () => {
    // 2026-12-30 is a Wednesday.
    const week = thisWeek(["2026-12-27", "2026-12-28", "2026-12-30", "2026-12-30"], "2026-12-30");
    expect(week.map((b) => b.count)).toEqual([1, 0, 2, 0, 0, 0, 0]);
    expect(week[0]!.from).toBe("2026-12-28");
    const eight = weekly(["2026-12-27", "2026-12-28"], "2026-12-30");
    expect(eight).toHaveLength(8);
    expect(eight.slice(-2).map((b) => b.count)).toEqual([1, 1]);
  });
  it("finds the longest run of days", () => {
    expect(longestStreak([])).toBe(0);
    expect(longestStreak(["2026-02-28", "2026-03-01", "2026-03-01", "2026-03-03"])).toBe(2);
  });
});

describe("study cards", () => {
  it("brings a card back later each time it is known, and today when it isn't", () => {
    let card = nextReview(null, true, "2026-01-01");
    expect(card).toEqual({ box: 1, dueOn: "2026-01-02" });
    // Known again the same day: not pushed further away.
    expect(nextReview(card, true, "2026-01-01")).toEqual(card);
    card = nextReview(card, true, "2026-01-02");
    expect(card).toEqual({ box: 2, dueOn: "2026-01-05" });
    expect(nextReview(card, false, "2026-01-03")).toEqual({ box: 0, dueOn: "2026-01-03" });
  });
});

describe("where to go on, and what is said about it", () => {
  it("resumes at the last opened lesson, else the next one not completed, wrapping round", () => {
    expect(resumeAt(lessons, done(), null)?.lessonId).toBe("a");
    expect(resumeAt(lessons, done("a"), "b")?.lessonId).toBe("b");
    expect(resumeAt(lessons, done("b"), "b")?.lessonId).toBe("c");
    expect(resumeAt(lessons, done("d", "e", "f"), "f")?.lessonId).toBe("a");
    expect(resumeAt(lessons, done("a", "b", "c", "d", "e", "f"), "f")).toBeNull();
    // The lesson last opened has left the course.
    expect(resumeAt(lessons, done("a"), "gone")?.lessonId).toBe("b");
  });
  it("names what is left", () => {
    expect(milestone(course, done())).toBeNull();
    expect(milestone(course, done("a"), "a")).toBe("Two lessons left in this module.");
    expect(milestone(course, done("a", "b", "c"), "c")).toBe("Module 1 is complete. 3 lessons left in the course.");
    expect(milestone(course, done("a", "b", "c", "d", "e"))).toBe("One lesson left in this course.");
    expect(milestone(course, done("a", "b", "c", "d", "e", "f"))).toBe(
      "You have completed every lesson in this course.",
    );
  });
  it("is gentle after a break", () => {
    const next = { courseTitle: "AI Foundations", left: 2 };
    expect(encouragement({ daysSinceStudy: 30, streak: 0, next })).toMatch(/Good to see you again/);
    expect(encouragement({ daysSinceStudy: 0, streak: 1, next })).toContain("2 lessons away from completing AI");
  });
  it("compares scores honestly", () => {
    expect(scoreChange([70])).toBeNull();
    expect(scoreChange([70, 85])).toBe("Your score improved from 70% to 85%. Keep going!");
    expect(scoreChange([85, 70])).toContain("70%, after 85% last time");
  });
});

it("earns milestones from facts only", () => {
  const none = {
    lessonsCompleted: 0,
    longestStreak: 0,
    bestScore: null,
    coursesMastered: 0,
    projectsMastered: 0,
    topTen: false,
  };
  expect(achievements(none).some((a) => a.earned)).toBe(false);
  const some = achievements({ ...none, lessonsCompleted: 9, bestScore: 90, longestStreak: 7 });
  expect(some.filter((a) => a.earned).map((a) => a.key)).toEqual(["first-step", "consistent", "high-achiever"]);
  expect(some.find((a) => a.key === "explorer")?.progress).toBe("9 of 10");
});
