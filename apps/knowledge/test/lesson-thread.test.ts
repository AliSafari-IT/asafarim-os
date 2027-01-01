import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LessonThread, MAX_POINTS } from "../components/LessonThread";
import type { CatalogCourse } from "../lib/learning";

const course = (lessons: number, slug = `c${lessons}`): CatalogCourse => ({
  id: slug,
  slug,
  title: `Course ${slug}`,
  summary: "",
  cover: { url: "", svg: "", alt: "" },
  modules: [],
  lessons,
  minutes: lessons,
});
const points = (html: string) => html.match(/<i>/g)?.length ?? 0;

describe("the lesson thread", () => {
  it("draws one point per real lesson and says the number in words", () => {
    const html = renderToStaticMarkup(LessonThread({ courses: [course(7), course(1)] }));
    expect(points(html)).toBe(8);
    expect(html).toContain("7 lessons");
    expect(html).toContain("1 lesson<");
    expect(html).toContain('aria-hidden="true"');
  });
  it("keeps the line and the words, without points, for a course too long to count", () => {
    expect(points(renderToStaticMarkup(LessonThread({ courses: [course(MAX_POINTS)] })))).toBe(MAX_POINTS);
    const html = renderToStaticMarkup(LessonThread({ courses: [course(MAX_POINTS + 1)] }));
    expect(points(html)).toBe(0);
    expect(html).toContain(`${MAX_POINTS + 1} lessons`);
  });
});
