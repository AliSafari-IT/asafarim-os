import { defineConfig, devices } from "@playwright/test";

/**
 * Knowledge's guest journeys in a real browser (#358), on their own: a throwaway PostgreSQL database seeded through
 * lib/ (e2e/seed.ts), and the production build served by `next start`. Guests only, so no identity stack is needed.
 *
 *   KNOWLEDGE_E2E_ADMIN_URL=postgres://postgres@localhost:5432/postgres pnpm --filter @asafarim/knowledge build
 *   KNOWLEDGE_E2E_ADMIN_URL=… pnpm --filter @asafarim/knowledge e2e
 */
const ADMIN_URL = process.env.KNOWLEDGE_E2E_ADMIN_URL ?? "postgres://postgres@localhost:5432/postgres";
const url = new URL(ADMIN_URL);
url.pathname = "/knowledge_e2e";
export const E2E_DATABASE_URL = url.toString();
const PORT = Number(process.env.KNOWLEDGE_E2E_PORT ?? 4141);
// #455: the same build again, WITHOUT AUTH_URL, so the auth routes are exercised both ways (e2e/forwarded-origin.spec.ts).
export const NO_AUTH_URL_PORT = Number(process.env.KNOWLEDGE_E2E_NO_AUTH_URL_PORT ?? 4142);

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/seed.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  // Pictures of pages (e2e/appearance.spec.ts): 0.1% of the pixels may differ, for smoothing at the edges of letters.
  expect: { timeout: 10_000, toHaveScreenshot: { maxDiffPixelRatio: 0.001 } },
  snapshotPathTemplate: "{testDir}/appearance/{arg}{ext}",
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL: `http://localhost:${PORT}`, trace: "retain-on-failure" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // A machine whose Chromium doesn't match this Playwright version can point at its own.
        launchOptions: process.env.KNOWLEDGE_E2E_CHROMIUM ? { executablePath: process.env.KNOWLEDGE_E2E_CHROMIUM } : {},
      },
    },
  ],
  webServer: [
    { command: "node e2e/identity-fixture.mjs", url: "http://localhost:4198/health", reuseExistingServer: false },
    {
      command: `next start --port ${PORT}`,
      url: `http://localhost:${PORT}/health/live`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        DATABASE_URL: E2E_DATABASE_URL,
        OIDC_ISSUER: "http://localhost:4198",
        AUTH_SESSION_REDIS_URL: process.env.KNOWLEDGE_E2E_REDIS_URL ?? "redis://localhost:6379/10",
        AUTH_SECRET: "knowledge-e2e-only-not-a-secret",
        AUTH_URL: `http://localhost:${PORT}`,
        // Knowledge's configured origin (lib/site.ts): the address this server is reached at, as `pnpm dev` and QA
        // set theirs. Sign-in return URLs are pinned to it (P2c, R07).
        KNOWLEDGE_PUBLIC_ORIGIN: `http://localhost:${PORT}`,
        // Likes and comments on lessons are on (lib/engagement.ts).
        ENGAGEMENT_SALT: "knowledge-e2e-only-engagement-salt",
      },
    },
    {
      command: `next start --port ${NO_AUTH_URL_PORT}`,
      url: `http://localhost:${NO_AUTH_URL_PORT}/health/live`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        DATABASE_URL: E2E_DATABASE_URL,
        OIDC_ISSUER: "http://localhost:4198",
        AUTH_SESSION_REDIS_URL: process.env.KNOWLEDGE_E2E_REDIS_URL ?? "redis://localhost:6379/10",
        AUTH_SECRET: "knowledge-e2e-only-not-a-secret",
        KNOWLEDGE_PUBLIC_ORIGIN: `http://localhost:${NO_AUTH_URL_PORT}`,
        ENGAGEMENT_SALT: "knowledge-e2e-only-engagement-salt",
      },
    },
  ],
});
