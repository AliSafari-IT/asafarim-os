import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

/** Knowledge's own colours (app/thread.css) on the theme's surfaces: readable in both themes, and equal however dark is chosen. */
const css = readFileSync(new URL("../app/thread.css", import.meta.url), "utf8");
const theme = readFileSync(createRequire(import.meta.url).resolve("@asafarim/theme/theme.css"), "utf8");

const block = (source: string, selector: string) => {
  const at = source.indexOf(`${selector} {`);
  if (at < 0) throw new Error(`no ${selector}`);
  const body = source.slice(source.indexOf("{", at) + 1, source.indexOf("}", at));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
};
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe("Knowledge's colours", () => {
  it("are the same in dark by choice and dark by the system", () => {
    expect(block(css, ':root[data-theme="dark"]')).toEqual(block(css, ':root:not([data-theme="light"])'));
  });
  for (const [name, mine, base] of [
    ["light", ":root", ":root"],
    ["dark", ':root[data-theme="dark"]', ':root[data-theme="dark"]'],
  ] as const) {
    it(`are readable in ${name}`, () => {
      const k = block(css, mine);
      const t = block(theme, base);
      for (const surface of [k["--k-page"]!, k["--k-code"]!, t["--card"]!, t["--card-2"]!]) {
        for (const text of [t["--ink"]!, t["--muted"]!, k["--k-thread"]!])
          expect(contrast(text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(k["--k-on-thread"]!, k["--k-thread"]!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(k["--k-on-thread"]!, k["--accent-hover"]!)).toBeGreaterThanOrEqual(4.5);
    });
  }
});
