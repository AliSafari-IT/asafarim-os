/**
 * P2c (AUTH-P2-R01 § 4), on the production build served by `next start`:
 *  - a sign-in callback that cannot be completed (identity's `error=access_denied`, a forged or missing state, no
 *    transaction cookies) lands on Knowledge's own generic page, with no Knowledge session;
 *  - that page never echoes its query: a forged `?error=` is no evidence about anyone's account;
 *  - the sign-up words are off by default.
 *  - R06 F1: the return path survives Auth.js's own round trip (its callback-url cookie is read back through the
 *    redirect check on every later auth request);
 *  - R07: on the origin Auth.js sends identity as redirect_uri (where the session cookie will be), which is the
 *    configured one: this server's KNOWLEDGE_PUBLIC_ORIGIN (playwright.config.ts), never production's or a foreign one.
 * The identity fixture serves discovery only, so no sign-in can complete here; the real-identity flow is P2d.
 */
import { expect, test } from "@playwright/test";

const SESSION_COOKIE = "__Host-asafarim.session-token.knowledge";
// Auth.js's default name over http (the e2e server); `__Secure-authjs.callback-url` over https.
const CALLBACK_COOKIE = "authjs.callback-url";
// lib/site.ts publicOrigin(): playwright.config.ts sets KNOWLEDGE_PUBLIC_ORIGIN to this server's own address.
const ORIGIN = `http://localhost:${process.env.KNOWLEDGE_E2E_PORT ?? 4141}`;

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

  test("/auth/sign-in (pages.signIn) with an error: the same generic page, never its query", async ({ page }) => {
    const res = await page.goto(
      "/auth/sign-in?error=OAuthCallbackError&error_description=Your%20account%20is%20suspended&reason=suspended&sub=abc123",
    );
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { name: "Sign-in not completed" })).toBeVisible();
    const text = (await page.getByTestId("sign-in-denied").innerText()).toLowerCase();
    for (const s of ["suspended", "oauthcallbackerror", "abc123", "callback"]) expect(text).not.toContain(s);
    await expect(page.getByTestId("sign-in-start")).toHaveCount(0);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  });

  test("/auth/sign-in without an error: one button, whose return path is a path on this site only", async ({
    page,
  }) => {
    // Auth.js's own sign-in route forwards to Knowledge's page with the callback URL.
    await page.goto(`/api/auth/signin?callbackUrl=${encodeURIComponent("/studio/courses")}`);
    await expect(page).toHaveURL(/\/auth\/sign-in\?/);
    await expect(page.getByTestId("sign-in-start")).toBeVisible();
    await expect(page.getByTestId("sign-in-denied")).toHaveCount(0);
    const next = page.getByTestId("sign-in-start").locator('input[name="next"]');
    await expect(next).toHaveValue("/studio/courses");
    for (const [callbackUrl, expected] of <const>[
      [`${ORIGIN}/studio`, "/studio"],
      ["https://evil.example/studio", "/"],
      ["//evil.example", "/"],
      ["/%2F%2Fevil.example", "/"],
    ]) {
      await page.goto(`/auth/sign-in?callbackUrl=${encodeURIComponent(callbackUrl)}`);
      await expect(next, callbackUrl).toHaveValue(expected);
    }
  });

  test("the sign-up words are off by default", async ({ page }) => {
    await page.goto("/studio");
    await expect(page.getByTestId("signin")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    expect(await page.content()).not.toContain("create an account");
  });

  test("R06 F1 / R07: the return path survives Auth.js's readback, on the redirect_uri's origin", async ({
    request,
  }) => {
    const back = "/courses/intro-to-sql/assessment?attempt=2";
    const callbackCookie = async () => (await request.storageState()).cookies.find((c) => c.name === CALLBACK_COOKIE);

    // 1. Start a sign-in as signInAction does (Auth.js's POST /signin/<provider> with the requested callbackUrl).
    //    (A forged base is covered by the unit tests and by e2e/forwarded-origin.spec.ts, on a second server without
    //    AUTH_URL: with it set, next-auth fixes the request's origin.)
    const { csrfToken } = (await (await request.get("/api/auth/csrf")).json()) as { csrfToken: string };
    const start = await request.post("/api/auth/signin/asafarim", {
      form: { csrfToken, callbackUrl: back },
      maxRedirects: 0,
    });
    expect(start.status()).toBe(302);
    const authorize = new URL(start.headers().location!);
    expect(authorize.origin).toBe("http://localhost:4198"); // off to identity
    // Auth.js derives redirect_uri from the request; the post-sign-in page must be on that same origin, where the
    // session cookie will be set.
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/asafarim`);
    expect(decodeURIComponent((await callbackCookie())!.value)).toBe(`${ORIGIN}${back}`);

    // 2. Every later auth request reads the cookie back through the redirect check (Auth.js's createCallbackUrl) and
    //    rewrites it if the answer differs. Before the fix this turned it into `${ORIGIN}/`: the path was lost.
    for (const path of ["/api/auth/session", "/api/auth/csrf", "/api/auth/providers"]) {
      const res = await request.get(path);
      expect(res.ok(), path).toBe(true);
      const rewritten = res
        .headersArray()
        .some((h) => /^set-cookie$/i.test(h.name) && h.value.startsWith(`${CALLBACK_COOKIE}=`));
      expect(rewritten, `${path} rewrote the callback-url cookie`).toBe(false);
      expect(decodeURIComponent((await callbackCookie())!.value), path).toBe(`${ORIGIN}${back}`);
    }
  });

  test("a callbackUrl on any other origin is stored as the home page on this one", async ({ request }) => {
    const { csrfToken } = (await (await request.get("/api/auth/csrf")).json()) as { csrfToken: string };
    for (const callbackUrl of [
      "https://evil.example/studio",
      "https://learn.asafarim.site/studio", // production's: not a trusted origin of this deployment
      "http://127.0.0.1:4141/studio", // this very server under another name
      "//evil.example/x",
    ]) {
      const res = await request.post("/api/auth/signin/asafarim", {
        form: { csrfToken, callbackUrl },
        maxRedirects: 0,
      });
      expect(res.status(), callbackUrl).toBe(302);
      const c = (await request.storageState()).cookies.find((x) => x.name === CALLBACK_COOKIE);
      expect(decodeURIComponent(c!.value), callbackUrl).toBe(`${ORIGIN}/`);
    }
  });
});
