import type { Page } from "@playwright/test";

/** What the accessibility and screenshot checks share: the two looks they test, and how wide a page really is. */
export const LOOKS = [
  { name: "desktop-light", colorScheme: "light", viewport: { width: 1440, height: 900 } },
  { name: "phone-dark", colorScheme: "dark", viewport: { width: 360, height: 800 } },
] as const;

/** Opens a page and waits for the network to go quiet and for the fonts. A diagram is drawn after that: wait for it. */
export async function open(page: Page, path: string) {
  const response = await page.goto(path, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  return response;
}

/** How many pixels the page scrolls sideways; 0 when everything fits. */
export const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
