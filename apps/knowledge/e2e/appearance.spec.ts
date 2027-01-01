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

/** Writes the dates and the version as they are in the pictures: the seed publishes everything today. */
function pinText() {
  for (const time of document.querySelectorAll("time")) time.textContent = "1 January 2027";
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const node = texts.currentNode as Text;
    if (node.parentElement?.closest("script, style")) continue;
    const pinned = node.data.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "2027-01-01").replace(/\b\d+\.\d+\.\d+\b/g, "1.4.0");
    if (pinned !== node.data) node.data = pinned;
  }
}

for (const look of LOOKS) {
  test.describe(look.name, () => {
    test.use({ colorScheme: look.colorScheme, viewport: look.viewport });

    for (const [name, path] of Object.entries(PAGES)) {
      test(`${name} looks as it did`, async ({ page }) => {
        await open(page, path);
        await page.evaluate(pinText);
        await expect(page).toHaveScreenshot(`${name}-${look.name}.png`);
      });
    }
  });
}
