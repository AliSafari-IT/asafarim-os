import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./session";

/**
 * Learning (#519): what a guest is offered on the home page; a learner completing lessons, resuming in another browser,
 * setting a goal; and nothing overflowing at phone, tablet and desktop widths. Seeded by e2e/seed.ts.
 */
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

test("a guest is shown one path as a thread, and starts at lesson one", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Web apps, from the basics");
  const path = page.getByTestId("path-card");
  await expect(path).toHaveCount(1);
  await expect(path).toContainText("3 lessons");
  await expect(path.getByTestId("lesson-thread").locator("i")).toHaveCount(3);
  // The course is on the path, so it isn't listed again; the articles that stand alone come first.
  await expect(page.getByTestId("course-choice")).toHaveCount(0);
  await expect(page.getByTestId("look-up").getByRole("listitem")).toHaveCount(4);
  await expect(page.getByTestId("look-up").getByRole("link").first()).toHaveText("Picture post");
  await expect(page.getByTestId("join")).toBeVisible();
  // No learner's figures for a guest.
  for (const id of ["continue", "goal", "streak", "overview"]) await expect(page.getByTestId(id)).toHaveCount(0);

  await path.getByTestId("path-start").click();
  await expect(page.getByTestId("lesson-step")).toHaveText("Lesson 1 of 3");

  // In the library, an article that is a lesson says where it stands and where to start.
  await page.goto("/library");
  const place = page.getByTestId("article-card").filter({ hasText: "Deploy it" }).getByTestId("lesson-place");
  await expect(place).toContainText("Lesson 3 of 3 in Ship a web app");
  await expect(place.getByRole("link", { name: "Start at lesson 1" })).toHaveAttribute("href", /\/lessons\//);
  await page.goto("/");
  await page.getByTestId("home-search").getByRole("searchbox").fill("container");
  await page.getByTestId("home-search").getByRole("button", { name: "Search" }).click();
  await expect(page).toHaveURL(/\/search\?q=container$/);
  await page.goto("/learning");
  await expect(page.getByTestId("learning-sign-in")).toBeVisible();
});

test("an old link to a later page of articles still works", async ({ page }) => {
  await page.goto("/?after=abc");
  await expect(page).toHaveURL(/\/library\?after=abc$/);
});

test("a learner completes lessons and picks up in another browser", async ({ page, browser }) => {
  await signIn(page, "e2e-student");
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome");
  await page.getByTestId("path-start").first().click();
  await page.getByTestId("start").click();
  await expect(page.getByTestId("lesson-step")).toHaveText("Lesson 1 of 3");
  // Reading isn't completing.
  await expect(page.getByTestId("progress-text").first()).toHaveText("0 of 3 lessons completed");
  await page.getByTestId("complete").click();
  await expect(page.getByTestId("lesson-step")).toHaveText("Lesson 2 of 3");
  await expect(page.getByTestId("progress-text").first()).toHaveText("1 of 3 lessons completed");

  // Another browser, the same account: the exact next lesson.
  const other = await (await browser.newContext()).newPage();
  await signIn(other, "e2e-student");
  await other.goto("/");
  const panel = other.getByTestId("continue");
  await expect(panel).toContainText("Build the API");
  await expect(panel).toContainText("1 of 3 completed");
  await expect(other.getByTestId("streak")).toContainText("1-day streak");
  await panel.getByTestId("continue-link").click();
  await expect(other.getByTestId("lesson-step")).toHaveText("Lesson 2 of 3");
  await other.getByTestId("complete").click();
  await expect(other.getByTestId("lesson-step")).toHaveText("Lesson 3 of 3");
  await other.getByTestId("complete").click();
  await expect(other).toHaveURL(/\/courses\/ship-a-web-app$/);
  await other.goto("/");
  await expect(other.getByTestId("continue")).toContainText("Test what you learned");
  await other.context().close();

  // A weekly goal.
  await page.goto("/learning#goal");
  await page.getByTestId("goal-form").getByRole("spinbutton").fill("4");
  await page.getByTestId("goal-form").getByRole("button").click();
  await expect(page.getByTestId("goal-text")).toContainText("3 of 4 lessons");
  await expect(page.getByTestId("achievement-first-step")).toContainText("Earned");
  await expect(page.getByTestId("achievement-explorer")).toContainText("3 of 10");
  // The chart has the same numbers as text.
  await page.getByTestId("activity-week").locator("summary").click();
  await expect(page.getByTestId("activity-week").getByRole("row")).toHaveCount(9);
});

test("another account sees none of it, and a page never holds an account id", async ({ page }) => {
  await signIn(page, "e2e-stranger");
  for (const path of ["/", "/learning", "/courses/ship-a-web-app"]) {
    await page.goto(path);
    expect(await page.content()).not.toMatch(/e2e-student|e2e-stranger/);
  }
  await expect(page.getByTestId("progress-text").first()).toHaveText("0 of 3 lessons completed");
});

test("nothing overflows on a phone, a tablet or a desktop", async ({ page }) => {
  const paths = ["/", "/library", "/courses", "/paths/web-apps", "/learning", "/courses/ship-a-web-app"];
  for (const subject of [null, "e2e-student"]) {
    if (subject) await signIn(page, subject);
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const path of paths) {
        await page.goto(path);
        expect(await overflow(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
      }
    }
  }
});
