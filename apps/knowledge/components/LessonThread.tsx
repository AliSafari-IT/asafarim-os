/**
 * The thread: a line with one point per real lesson, course after course. The points are decoration for the eye; every
 * course names itself and says how many lessons it has in words.
 */
import Link from "next/link";
import type { CSSProperties } from "react";
import type { CatalogCourse } from "@/lib/learning";
import { lessonCount } from "@/lib/format";

/** More points than this can't be told apart: the line stays, and the words carry the number. */
export const MAX_POINTS = 40;

export function LessonThread({ courses }: { courses: readonly CatalogCourse[] }) {
  return (
    <ol className="thread" data-testid="lesson-thread">
      {courses.map((c) => (
        <li key={c.slug} style={{ "--lessons": c.lessons } as CSSProperties}>
          <span className={c.lessons > 20 ? "thread-line dense" : "thread-line"} aria-hidden="true">
            {c.lessons <= MAX_POINTS ? Array.from({ length: c.lessons }, (_, i) => <i key={i} />) : null}
          </span>
          <h2>
            <Link href={`/courses/${c.slug}`}>{c.title}</Link>
          </h2>
          <p>{lessonCount(c.lessons)}</p>
        </li>
      ))}
    </ol>
  );
}
