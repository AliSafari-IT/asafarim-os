import { expect, test } from "@playwright/test";
import { LOOKS, open } from "./pages";

/**
 * How the main pages look (#528), compared with the pictures in e2e/appearance/. Another computer draws text with
 * other fonts, so the pictures come from the CI runner and are compared only there; README.md says how to renew them.
 * KNOWLEDGE_E2E_COMPARE=1 compares anyway, against pictures you made on the same computer.
 */
test.skip(!process.env.CI && !process.env.KNOWLEDGE_E2E_COMPARE, "compared on the CI runner only");

const PAGES = {
  home: "/",
  course: "/courses/ship-a-web-app",
  library: "/library",
  article: "/articles/reading-guide",
  search: "/search?q=container",
};

for (const look of LOOKS) {
  test.describe(look.name, () => {
    test.use({ colorScheme: look.colorScheme, viewport: look.viewport });

    for (const [name, path] of Object.entries(PAGES)) {
      test(`${name} looks as it did`, async ({ page }) => {
        await open(page, path);
        // The seed publishes everything today; the picture shouldn't change with the date.
        await page.locator("time").evaluateAll((all) => all.forEach((t) => (t.textContent = "1 January 2027")));
        await expect(page).toHaveScreenshot(`${name}-${look.name}.png`);
      });
    }
  });
}
