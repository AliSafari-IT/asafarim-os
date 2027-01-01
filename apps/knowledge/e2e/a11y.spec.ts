import { readFileSync } from "node:fs";
import type { AxeResults } from "axe-core";
import { expect, test, type Page } from "@playwright/test";
import { LOOKS, open, overflow } from "./pages";
import { signIn } from "./session";

/**
 * Accessibility (#528): axe-core on the key pages, wide in the light theme and phone-sized in the dark one. Any
 * finding that isn't in KNOWN fails, whatever its impact. The same visit checks that the page doesn't scroll sideways.
 * axe finds only part of what can be wrong; keyboard behaviour is in the other specs.
 *
 * Guests and learners only. The Studio needs Core's permission service, which this suite doesn't run.
 */
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

/** Found when these checks were added and not repaired yet. Each covers one element; take it out once it is repaired. */
const KNOWN = [
  // @asafarim/app-sdk's account button: the initials it shows aren't in its label.
  { rule: "label-content-name-mismatch", page: /./, html: 'class="asafarim-user__button"' },
  // A learner's home page goes from its h1 to a path's h3.
  { rule: "heading-order", page: /^\/$/, html: '<h3><a href="/paths/web-apps">' },
  // The assessment runner has no h1.
  { rule: "page-has-heading-one", page: /^assessment (question|review)/, html: "<html " },
];

async function check(page: Page, name: string) {
  await page.evaluate(AXE);
  const found = await page.evaluate(async () => {
    const { axe } = window as unknown as { axe: { run: (root: Document) => Promise<AxeResults> } };
    const { violations } = await axe.run(document);
    return violations.flatMap((v) =>
      v.nodes.map((n) => ({ rule: v.id, impact: v.impact, help: v.help, html: n.html })),
    );
  });
  const isNew = found.filter(
    (f) => !KNOWN.some((k) => k.rule === f.rule && k.page.test(name) && f.html.includes(k.html)),
  );
  expect.soft(isNew, `${name}: accessibility`).toEqual([]);
  expect.soft(await overflow(page), `${name}: pixels of sideways scrolling`).toBe(0);
}

const COURSE = "/courses/ship-a-web-app";
const GUEST: [path: string, status: number][] = [
  ["/", 200],
  ["/courses", 200],
  ["/paths/web-apps", 200],
  [COURSE, 200],
  [`${COURSE}/cards`, 200],
  [`${COURSE}/rankings`, 200],
  [`${COURSE}/assessment`, 200],
  ["/library", 200],
  ["/articles/reading-guide", 200],
  ["/articles/picture-post", 200],
  ["/articles/video-demo", 200],
  ["/tags/planning", 200],
  ["/search", 200],
  ["/search?q=container", 200],
  ["/search?q=nothing-like-this", 200],
  ["/assessments", 200],
  ["/learning", 200],
  ["/auth/denied", 200],
  ["/articles/no-such-article", 404],
];

for (const look of LOOKS) {
  test.describe(look.name, () => {
    test.use({ colorScheme: look.colorScheme, viewport: look.viewport });

    test("a guest's pages have no accessibility findings", async ({ page }) => {
      for (const [path, status] of GUEST) {
        expect.soft((await open(page, path))?.status(), path).toBe(status);
        // The drawn diagram, not the source shown until then.
        if (path === "/articles/picture-post") {
          await expect(page.getByTestId("diagram").locator("svg")).toBeVisible();
        }
        await check(page, path);
      }
      await open(page, COURSE);
      await page.getByTestId("start").click();
      await expect(page.getByTestId("lesson-step")).toHaveText("Lesson 1 of 3");
      await check(page, "lesson");
    });

    test("a learner's pages have no accessibility findings", async ({ page }) => {
      await signIn(page, `e2e-a11y-${look.name}`);
      for (const path of ["/", "/learning", "/account", `${COURSE}/assessment`]) {
        expect.soft((await open(page, path))?.status(), path).toBe(200);
        await check(page, path);
      }
      await page.getByTestId("start-attempt").click();
      for (let i = 0; i < 3; i++) {
        await expect(page.getByTestId("assessment-runner")).toBeVisible();
        await check(page, `assessment question ${i + 1}`);
        await page.getByTestId("runner-option").first().click();
        if (i < 2) await page.getByTestId("next-question").click();
      }
      await page.getByTestId("review-attempt").click();
      await expect(page.getByTestId("runner-review")).toBeVisible();
      await check(page, "assessment review");
    });
  });
}
