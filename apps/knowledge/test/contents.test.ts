import { describe, expect, it } from "vitest";
import { contentsOf, headingTags, parseDoc, type Doc } from "../lib/doc";

const doc = (...levels: [number, string][]): Doc => {
  const r = parseDoc({
    type: "doc",
    content: levels.map(([level, text]) => ({ type: "heading", attrs: { level }, content: [{ type: "text", text }] })),
  });
  if (!r.ok) throw new Error(r.error);
  return r.doc;
};
const tags = (d: Doc) => d.content.map(headingTags(d));

describe("an article's outline", () => {
  it("starts at h2 and leaves no level out, whichever levels the author used", () => {
    expect(tags(doc([2, "A"], [3, "B"], [2, "C"]))).toEqual(["h2", "h3", "h2"]);
    expect(tags(doc([1, "A"], [3, "B"]))).toEqual(["h2", "h3"]);
    expect(tags(doc([3, "A"]))).toEqual(["h2"]);
  });
  it("lists the two largest levels, with the same anchors as the headings", () => {
    expect(contentsOf(doc([1, "Set up"], [2, "Set up"], [3, "Detail"]))).toEqual([
      { id: "set-up", text: "Set up", sub: false },
      { id: "set-up-2", text: "Set up", sub: true },
    ]);
    expect(contentsOf(doc())).toEqual([]);
  });
  it("keeps the words of a heading apart at a line break", () => {
    const r = parseDoc({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: "Getting" }, { type: "hardBreak" }, { type: "text", text: "started" }],
        },
      ],
    });
    expect(r.ok && contentsOf(r.doc)[0]?.text).toBe("Getting started");
  });
  it("never uses an anchor the page itself reserves for its skip link", () => {
    for (const { id } of contentsOf(doc([2, "_content"], [2, "_lesson"], [2, "Lesson"]))) expect(id).not.toMatch(/^_/);
  });
});
