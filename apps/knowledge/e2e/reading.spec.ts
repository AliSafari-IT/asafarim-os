import { expect, test } from "@playwright/test";
import { GUIDE_CODE } from "./guide";
import { signIn } from "./session";

/** Finding a way around (search, the top bar, the skip link) and reading: the contents list, code, a lesson's thread. */

test("the search page keeps the words and the button on one line, with the filters under them", async ({ page }) => {
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/search");
    const input = (await page.getByTestId("search-q").boundingBox())!;
    const button = (await page.getByTestId("search-submit").boundingBox())!;
    const level = (await page.getByTestId("facet-level").boundingBox())!;
    expect(button.height, `button at ${width}`).toBeLessThanOrEqual(48);
    expect(Math.abs(input.y - button.y), `same line at ${width}`).toBeLessThan(2);
    expect(button.x).toBeGreaterThanOrEqual(input.x + input.width);
    expect(level.y).toBeGreaterThan(input.y + input.height);
  }
  // Nothing has a topic here, so there is no filter that offers only "Any".
  await expect(page.getByTestId("facet-topic")).toHaveCount(0);
});

test("the top bar marks the place you are in, and the first Tab skips past it", async ({ page }) => {
  for (const [path, id, current] of [
    ["/", "home-link", "page"],
    ["/courses/ship-a-web-app", "home-link", "true"],
    ["/library", "library-link", "page"],
    ["/articles/deploy-it", "library-link", "true"],
    ["/learning", "learning-link", "page"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByTestId(id)).toHaveAttribute("aria-current", current);
    await expect(page.locator(".main-nav > [aria-current]")).toHaveCount(1);
  }
  await page.goto("/library");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  // The first thing in the page itself, not in the bar.
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest("main")))).toBe(true);
});

test("a long article lists its sections, and an address with a section still opens there", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/articles/reading-guide");
  const contents = page.getByTestId("contents");
  await expect(contents.getByRole("link")).toHaveText(["First section", "Second section", "Third section"]);
  await contents.getByRole("link", { name: "Second section" }).click();
  await expect(page).toHaveURL(/#second-section$/);
  await expect(contents.getByRole("link", { name: "Second section" })).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("share")).toHaveCount(1);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/articles/reading-guide#third-section");
  await expect(page.getByRole("heading", { name: "Third section" })).toBeInViewport();
  await expect(contents).toBeHidden();
  await page.getByTestId("contents-fold").locator("summary").click();
  await expect(page.getByTestId("contents-fold").getByRole("link")).toHaveCount(3);
  // Two sections or fewer need no list.
  await page.goto("/articles/deploy-it");
  await expect(page.getByTestId("contents-fold")).toHaveCount(0);
});

test("Copy takes the code exactly as the author wrote it", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/articles/reading-guide");
  await page.getByTestId("copy-code").click();
  await expect(page.getByTestId("copy-code")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(GUIDE_CODE);
});

test("a lesson shows the course's thread beside it, folded above the text on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/courses/ship-a-web-app");
  await page.getByTestId("start").click();
  const wide = page.getByRole("navigation", { name: "Course outline" });
  await expect(wide.getByTestId("outline-lesson")).toHaveCount(3);
  const text = (await page.getByTestId("lesson").boundingBox())!;
  expect((await wide.boundingBox())!.x).toBeLessThan(text.x);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(wide).toBeHidden();
  const fold = page.getByText("All 3 lessons");
  expect((await fold.boundingBox())!.y).toBeLessThan((await page.getByTestId("lesson").boundingBox())!.y);
  await fold.click();
  await page.getByRole("navigation", { name: "All lessons" }).getByRole("link", { name: "Deploy it" }).click();
  await expect(page.getByTestId("lesson-step")).toHaveText("Lesson 3 of 3");
});

test("in an assessment, arrows inside the answers change only the answer", async ({ page }) => {
  await signIn(page, "e2e-keyboard");
  await page.goto("/courses/ship-a-web-app/assessment");
  await page.getByTestId("start-attempt").click();
  const current = page.locator(".palette-dot.current");
  const heading = page.getByTestId("runner-question").getByRole("heading");
  // Outside the answers the arrows move, and the new question takes the focus.
  await expect(current).toHaveText("1");
  await page.keyboard.press("ArrowRight");
  await expect(current).toHaveText("2");
  await expect(heading).toBeFocused();
  // On to a question with radio buttons.
  const radios = page.getByRole("radio");
  for (let i = 0; i < 2 && (await radios.count()) === 0; i++) await page.keyboard.press("ArrowRight");
  const at = await current.textContent();
  await radios.first().focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  await expect(radios.nth(1)).toBeChecked();
  await expect(current).toHaveText(at!);
  await page.keyboard.press("ArrowLeft");
  await expect(radios.first()).toBeChecked();
  await expect(current).toHaveText(at!);
});
