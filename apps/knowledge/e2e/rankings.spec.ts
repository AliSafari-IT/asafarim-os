import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./session";

/**
 * Course rankings (#519): people without a username, or who never joined, leave no trace on any page; a learner sees
 * what others will see before joining, and is gone at once on leaving. Seeded by e2e/seed.ts.
 */
const RANKING = "/courses/ship-a-web-app/rankings";
const PRIVATE = /@example|e2e-(ghost|quiet|nora|omar|racer)|quiet_one/;

/** What each row says, without the decorative avatar. */
const rows = (page: Page) =>
  page
    .getByTestId("ranking")
    .locator("tbody tr")
    .evaluateAll((trs) =>
      trs.map((tr) =>
        [...tr.children]
          .map((cell) => {
            const copy = cell.cloneNode(true) as HTMLElement;
            for (const hidden of copy.querySelectorAll("[aria-hidden]")) hidden.remove();
            return copy.textContent!.trim();
          })
          .join("|"),
      ),
    );

test("a guest sees only those who take part, with no gap, count or trace of anyone else", async ({ page }) => {
  const response = await page.goto(RANKING);
  // Never kept by a browser or a proxy: someone who leaves must be gone from the next view.
  expect(response!.headers()["cache-control"]).toContain("no-store");
  expect(await rows(page)).toEqual(["1|Nora|67%", "2|omar_k|33%"]);
  await expect(page.getByTestId("participants")).toHaveText("2 learners take part.");
  await expect(page.getByTestId("scoring-note")).toBeVisible();
  for (const path of [RANKING, "/", "/courses/ship-a-web-app", "/courses", "/library"]) {
    await page.goto(path);
    expect(await page.content(), path).not.toMatch(PRIVATE);
  }
  await page.goto("/");
  await expect(page.getByTestId("top-learners")).toContainText("Nora");
  await page.getByTestId("top-learners").getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`${RANKING}$`));
});

test("a learner chooses a username, sees the preview, joins and leaves", async ({ page, browser }) => {
  await signIn(page, "e2e-racer");
  await page.goto(RANKING);
  const form = page.getByTestId("username-form");
  // Nothing is filled in for them.
  await expect(form.getByRole("textbox")).toHaveValue("");
  await form.getByRole("textbox").fill("NORA");
  await form.getByRole("button").click();
  await expect(page.getByTestId("error")).toContainText("taken");
  await form.getByRole("textbox").fill("racer_1");
  await form.getByRole("button").click();
  // A username alone joins nothing.
  await expect(page.getByTestId("ranking-preview")).toContainText("racer_1");
  await expect(page.getByTestId("join")).toBeVisible();

  await page.goto("/courses/ship-a-web-app/assessment");
  await page.getByTestId("start-attempt").click();
  for (let i = 0; i < 3; i++) {
    await page.getByTestId("runner-option").first().click();
    if (i < 2) await page.getByTestId("next-question").click();
  }
  await page.getByTestId("review-attempt").click();
  await page.getByTestId("submit-attempt").click();
  await expect(page.getByTestId("attempt-result")).toBeVisible();

  const guest = await (await browser.newContext()).newPage();
  await page.goto(RANKING);
  await expect(page.getByTestId("ranking-preview")).toContainText("racer_1");
  await guest.goto(RANKING);
  await expect(guest.getByTestId("ranking")).not.toContainText("racer_1");

  await page.getByTestId("join").click();
  await expect(page.getByTestId("ranking-me")).toContainText("racer_1");
  await guest.reload();
  await expect(guest.getByTestId("ranking")).toContainText("racer_1");
  await expect(guest.getByTestId("ranking-me")).toHaveCount(0);

  await page.goto("/account");
  await expect(page.getByTestId("joined-boards")).toContainText("Ship a web app");
  await page.getByTestId("remove-username").click();
  await expect(page.getByTestId("username-form").getByRole("textbox")).toHaveValue("");
  await guest.reload();
  await expect(guest.getByTestId("ranking")).not.toContainText("racer_1");
  await guest.goto("/");
  await expect(guest.getByTestId("top-learners")).not.toContainText("racer_1");
  await guest.context().close();
});

test("a course without an assessment has no ranking page, and a ranking fits a phone", async ({ page }) => {
  expect((await page.goto("/courses/testing-in-practice/rankings"))?.status()).toBe(404);
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(RANKING);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }
});

test("a learner picks an avatar with the keyboard, and the ranking shows it", async ({ page }) => {
  await signIn(page, "e2e-nora@example.test");
  await page.goto("/account");
  const form = page.getByTestId("avatar-form");
  await form.getByRole("radio", { name: "First letter of your username" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(form.getByRole("radio", { name: "Fox" })).toBeChecked();
  await form.getByRole("radio", { name: "Coral" }).check();
  await form.getByRole("button", { name: "Save avatar" }).click();
  await expect(page.locator(".current-avatar").getByTestId("learner-avatar")).toHaveAttribute(
    "data-avatar",
    "fox-coral",
  );
  await page.goto(RANKING);
  await expect(page.getByTestId("ranking-me").getByTestId("learner-avatar")).toHaveAttribute(
    "data-avatar",
    "fox-coral",
  );
});

test("a class is closed to guests and to people who only asked to join", async ({ page }) => {
  await signIn(page, "e2e-nora@example.test");
  await page.goto("/learning#classes");
  await page.getByTestId("my-classes").getByRole("link", { name: "Evening group" }).click();
  await expect(page.getByTestId("ranking-me")).toContainText("Nora");
  expect(await page.content()).not.toMatch(/@example|omar_k/);
  const url = page.url();

  await page.context().clearCookies();
  await page.goto(url);
  await expect(page.getByTestId("class-sign-in")).toBeVisible();
  expect(await page.content()).not.toContain("Evening group");

  await signIn(page, "e2e-omar@example.test");
  await page.goto("/learning");
  await page.getByTestId("join-class").getByRole("textbox").fill("evening-234");
  await page.getByTestId("join-class").getByRole("button").click();
  await expect(page.getByTestId("my-classes")).toContainText("waiting for the instructor");
  expect((await page.goto(url))?.status()).toBe(404);
});
