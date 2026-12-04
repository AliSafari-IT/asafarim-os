import { defineConfig, devices } from "@playwright/test";

/**
 * P2d (AUTH-P2-R01 § 5): Knowledge's account and profile acceptance, K1–K10, against the REAL identity (local mode,
 * email codes), core-api and Knowledge's production build. The services are started by
 * scripts/dev/knowledge-identity-e2e.mjs (`pnpm e2e:knowledge-identity`), which runs this config twice: Knowledge's
 * client on public admission (everything not tagged @restricted), then on restricted admission (@restricted).
 * Synthetic people only (@e2e.test). Not part of `pnpm --filter @asafarim/knowledge e2e` (playwright.config.ts).
 */
export default defineConfig({
  testDir: "./e2e-identity",
  globalSetup: "./e2e-identity/content.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL: process.env.KIE2E_BASE_URL ?? "http://localhost:4340", trace: "retain-on-failure" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: process.env.KNOWLEDGE_E2E_CHROMIUM ? { executablePath: process.env.KNOWLEDGE_E2E_CHROMIUM } : {},
      },
    },
  ],
});
