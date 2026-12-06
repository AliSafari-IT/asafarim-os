import { expect, test, type Page } from "@playwright/test";

/**
 * Diagrams follow the theme: a Mermaid diagram is drawn in Mermaid's dark theme on a dark page and drawn again when
 * the toggle changes the theme (components/MermaidDiagram.tsx). Seeded by e2e/seed.ts (picture-post).
 */
const labelFill = (page: Page) =>
  page
    .getByTestId("diagram")
    .locator("svg .node rect, svg .node path")
    .first()
    .evaluate((el) => getComputedStyle(el).fill);

test("a Mermaid diagram is redrawn when the theme changes", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/articles/picture-post");
  await expect(page.getByTestId("diagram").locator("svg")).toBeVisible();
  const light = await labelFill(page);

  await page.locator("[data-theme-toggle]").first().click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(() => labelFill(page)).not.toBe(light);
  const dark = await labelFill(page);

  // A page opened in dark mode draws it dark straight away.
  await page.reload();
  await expect(page.getByTestId("diagram").locator("svg")).toBeVisible();
  await expect.poll(() => labelFill(page)).toBe(dark);
});
