import type { LaunchOptions } from "@playwright/test";

/**
 * How both suites start Chromium (playwright.config.ts, playwright.identity.config.ts).
 *
 * Production builds load the page-view script from our real analytics server (lib/umami.ts; Testora and Hub do the
 * same). When a CI runner can't reach it, a page never finishes loading and the run fails. So the browser doesn't
 * know that address: the script fails at once, in every page of every app the suites open, and no test is counted.
 */
export const launchOptions: LaunchOptions = {
  args: ["--host-resolver-rules=MAP analytics.asafarim.site ~NOTFOUND"],
  // A machine whose Chromium doesn't match this Playwright version can point at its own.
  ...(process.env.KNOWLEDGE_E2E_CHROMIUM ? { executablePath: process.env.KNOWLEDGE_E2E_CHROMIUM } : {}),
};
