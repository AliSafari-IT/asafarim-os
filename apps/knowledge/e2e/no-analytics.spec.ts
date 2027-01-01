import { expect, test } from "@playwright/test";
import { UMAMI_SCRIPT_URL } from "../lib/umami";

test("the tests never reach the real analytics server, and pages load without it (#530)", async ({ browser }) => {
  // A context of its own, as the identity suite opens them: the block belongs to the browser, not to one page.
  const context = await browser.newContext();
  const page = await context.newPage();
  const failed = page.waitForEvent("requestfailed", (r) => r.url() === UMAMI_SCRIPT_URL);
  await page.goto("/");
  expect((await failed).failure()?.errorText).toBe("net::ERR_NAME_NOT_RESOLVED");
  await context.close();
});
