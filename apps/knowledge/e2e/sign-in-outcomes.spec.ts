/**
 * P2c (AUTH-P2-R01 § 4), on the production build served by `next start`:
 *  - a sign-in callback that cannot be completed (identity's `error=access_denied`, a forged or missing state, no
 *    transaction cookies) lands on Knowledge's own generic page, with no Knowledge session;
 *  - that page never echoes its query: a forged `?error=` is no evidence about anyone's account;
 *  - the sign-up words are off by default.
 * The identity fixture serves discovery only, so no sign-in can complete here; the real-identity flow is P2d.
 */
import { expect, test } from "@playwright/test";

const SESSION_COOKIE = "__Host-asafarim.session-token.knowledge";

test.describe("sign-in outcomes", () => {
  for (const [label, query] of [
    [
      "identity refused (access_denied) with a forged state",
      "error=access_denied&error_description=account_suspended&state=forged",
    ],
    ["a code with a forged state", "code=forged&state=forged"],
    ["a code with no state", "code=forged"],
  ]) {
    test(`callback: ${label} → the generic page, no session`, async ({ page, context }) => {
      await page.goto(`/api/auth/callback/asafarim?${query}`);
      await expect(page).toHaveURL(/\/auth\/denied(\?|$)/);
      await expect(page.getByTestId("sign-in-denied")).toBeVisible();
      await expect(page.getByRole("heading", { name: "Sign-in not completed" })).toBeVisible();
      const cookies = await context.cookies();
      expect(cookies.map((c) => c.name)).not.toContain(SESSION_COOKIE);
    });
  }

  test("the page ignores its query: no reason, provider text or identifier is shown", async ({ page }) => {
    const res = await page.goto(
      "/auth/denied?error=AccessDenied&error_description=Your%20account%20is%20suspended&reason=suspended&sub=abc123",
    );
    expect(res?.status()).toBe(200);
    const text = (await page.getByTestId("sign-in-denied").innerText()).toLowerCase();
    for (const s of ["suspended", "accessdenied", "abc123", "access denied"]) expect(text).not.toContain(s);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  });

  test("the sign-up words are off by default", async ({ page }) => {
    await page.goto("/studio");
    await expect(page.getByTestId("signin")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    expect(await page.content()).not.toContain("create an account");
  });
});
