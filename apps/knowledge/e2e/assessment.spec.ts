import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { createRedisStore } from "@asafarim/auth-runtime/stores/redis";
import { createSessionRuntime } from "@asafarim/auth-runtime/session";
import { createOidcClient } from "@asafarim/auth-runtime/oidc";
import { centralSessionCookieName } from "@asafarim/auth-runtime/authjs-central";
import { encode } from "next-auth/jwt";

/**
 * A signed-in learner takes a course's assessment: a guest is asked to sign in; the learner answers three questions
 * (radio and checkboxes, a palette, review), submits, sees the graded result with explanations and per-lesson
 * scores, and the 3-day lock with the insights on the assessment page. Seeded by e2e/seed.ts. The session is a
 * signed Auth.js cookie linked to an encrypted Redis session and the UI-only Identity fixture. Real SSO is tested in Flow’s OS suite. With KNOWLEDGE_E2E_SCREENSHOTS set to a folder, it saves the
 * runner, the result and the insights in light and dark, desktop and phone.
 */
const COOKIE = centralSessionCookieName("knowledge");

async function signIn(page: Page, subject: string) {
  const secret = "knowledge-e2e-only-not-a-secret";
  const redis = new Redis(process.env.KNOWLEDGE_E2E_REDIS_URL ?? "redis://localhost:6379/10");
  const store = createRedisStore({
    redis,
    secret: createHash("sha256").update(secret).digest(),
    prefix: "central-auth:knowledge",
  });
  let centralSessionId: string;
  try {
    const issuer = "http://localhost:4198";
    const runtime = createSessionRuntime({
      origin: "http://localhost:4141",
      store,
      flows: store,
      bounds: { absoluteMs: 43200000, idleMs: null, freshMs: 300000, revalidateMs: 1 },
      oidc: createOidcClient({
        issuer,
        clientId: "knowledge",
        redirectUri: "http://localhost:4141/api/auth/callback/asafarim",
        allowInsecureHttp: true,
      }),
    });
    centralSessionId = (
      await runtime.adopt({
        identityKey: { iss: issuer, sub: subject },
        authTime: Math.floor(Date.now() / 1000),
        issuedAt: Math.floor(Date.now() / 1000),
        accessToken: subject,
        expiresIn: 3600,
      })
    ).sessionId;
  } finally {
    await redis.quit();
  }
  const value = await encode({
    token: { centralSessionId, sub: subject, name: "Lena Learner", signedInAt: Math.floor(Date.now() / 1000) },
    secret: "knowledge-e2e-only-not-a-secret",
    salt: COOKIE,
  });
  await page
    .context()
    .addCookies([
      { name: COOKIE, value, domain: "localhost", path: "/", httpOnly: true, secure: true, sameSite: "Lax" },
    ]);
}

const shots = process.env.KNOWLEDGE_E2E_SCREENSHOTS;
async function capture(page: Page, name: string) {
  if (!shots) return;
  for (const scheme of ["light", "dark"] as const) {
    for (const [label, size] of [
      ["desktop", { width: 1200, height: 900 }],
      ["phone", { width: 390, height: 844 }],
    ] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(size);
      await page.screenshot({ path: `${shots}/${name}-${scheme}-${label}.png`, fullPage: true });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 900 });
}

test("a learner takes a course assessment and sees where to study more", async ({ page }) => {
  await page.goto("/courses/ship-a-web-app");
  await page.getByTestId("assessment-link").click();
  await expect(page.getByTestId("assessment-sign-in")).toBeVisible();

  await signIn(page, "e2e-learner");
  await page.goto("/courses/ship-a-web-app/assessment");
  await expect(page.getByTestId("assessment-start")).toContainText("3");
  await page.getByTestId("start-attempt").click();
  await expect(page).toHaveURL(/\/assessment\/attempts\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("assessment-runner")).toBeVisible();
  // The browser never gets the answers.
  expect(await page.content()).not.toMatch(/"correct":true/);

  // Answer: the first option of each question (some will be wrong, as options are shuffled).
  for (let i = 0; i < 3; i++) {
    await page.getByTestId("runner-option").first().click();
    if (i === 0) await capture(page, "runner");
    if (i < 2) await page.getByTestId("next-question").click();
  }
  await page.getByTestId("review-attempt").click();
  await expect(page.getByTestId("runner-review")).toContainText("You answered 3 of 3");
  await page.getByTestId("submit-attempt").click();

  await expect(page.getByTestId("attempt-result")).toBeVisible();
  await expect(page.getByTestId("result-question")).toHaveCount(3);
  await expect(page.getByTestId("attempt-lessons")).toBeVisible();
  await capture(page, "result");

  await page.goto("/courses/ship-a-web-app/assessment");
  await expect(page.getByTestId("retake-lock")).toContainText("Next attempt");
  await expect(page.getByTestId("assessment-insights")).toBeVisible();
  await expect(page.getByTestId("attempt-list").locator("li")).toHaveCount(1);
  await capture(page, "insights");
});

test("Assessments in the top bar lists what can be taken, and where the learner stands", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("assessments-nav").click();
  await expect(page).toHaveURL(/\/assessments$/);
  const card = page.getByTestId("available-assessment").filter({ hasText: "Ship a web app" });
  await expect(card).toContainText("Sign in to take it.");
  // The card's title is the course's, and links to it.
  await expect(card.getByTestId("assessment-course-link")).toHaveText("Ship a web app");
  await expect(card.getByTestId("assessment-course-link")).toHaveAttribute("href", "/courses/ship-a-web-app");

  await signIn(page, "e2e-newcomer");
  await page.goto("/assessments");
  await expect(card).toContainText("Not taken yet.");
  await card.getByRole("link", { name: "Start" }).click();
  await expect(page).toHaveURL(/\/courses\/ship-a-web-app\/assessment$/);

  // The learner from the first test has a result: it shows, with the retake lock, and links to the insights.
  await signIn(page, "e2e-learner");
  await page.goto("/assessments");
  await expect(page.getByTestId("my-assessments")).toContainText("Ship a web app");
  await expect(card).toContainText("Next attempt from");
  await capture(page, "assessments-home");
});

test("an action's outcome pops up as a toast and leaves the address clean", async ({ page }) => {
  await signIn(page, "e2e-learner");
  await page.goto("/courses/ship-a-web-app/assessment?error=assessment_locked#top");
  const toast = page.getByTestId("notify-toast");
  await expect(toast).toHaveAttribute("data-variant", "error");
  await expect(toast).toContainText("3 days after your last attempt");
  await expect(toast).toBeInViewport();
  // Shown once: the code is gone from the address (the hash stays), so a reload doesn't repeat it.
  await expect(page).toHaveURL(/\/courses\/ship-a-web-app\/assessment#top$/);
  // Errors stay until closed.
  await toast.getByRole("button", { name: "Close notification" }).click();
  await expect(toast).toHaveCount(0);
  // An unknown code shows nothing of its own text.
  await page.goto("/courses/ship-a-web-app/assessment?error=%3Cb%3Ehello%3C%2Fb%3E");
  await expect(page.getByTestId("notify-toast")).toContainText("Something went wrong.");
});
