/**
 * Page-view counting on the public pages by our own Umami at analytics.asafarim.site (the "ASafariM Knowledge" website
 * of deploy/analytics/websites.json). Cookie-less, next to
 * the first-party counts in lib/analytics. The studio is never counted: its pages show drafts, so the tracker's
 * before-send hook drops anything sent while the address is under /studio (client navigation included).
 *
 * UMAMI_WEBSITE_ID overrides the website (empty turns counting off); only production builds count, and only on
 * learn.asafarim.site (data-domains), so local and CI runs send nothing.
 */
export const UMAMI_SCRIPT_URL = "https://analytics.asafarim.site/script.js";
export const DEFAULT_UMAMI_WEBSITE_ID = "07183cbc-f0aa-47f1-8e0f-c9639f9277eb";
export const UMAMI_DOMAINS = "learn.asafarim.site";
/** The global the tracker's data-before-send names. */
export const UMAMI_BEFORE_SEND = "knowledgeUmamiBeforeSend";

/** Paths never counted. */
export const UMAMI_PRIVATE_PATH = /^\/studio(\/|$)/;

export function umamiWebsiteId(env: Record<string, string | undefined> = process.env): string | null {
  if (env.NODE_ENV !== "production") return null;
  const id = (env.UMAMI_WEBSITE_ID ?? DEFAULT_UMAMI_WEBSITE_ID).trim();
  return id || null;
}

/** The before-send hook: the payload unchanged, or null (no send) on a private path. */
export function umamiBeforeSend<T>(pathname: string, payload: T): T | null {
  return UMAMI_PRIVATE_PATH.test(pathname) ? null : payload;
}

/** The inline script that defines the hook in the browser (the same rule as umamiBeforeSend). */
export const UMAMI_BEFORE_SEND_SCRIPT = `window.${UMAMI_BEFORE_SEND}=function(t,p){return ${UMAMI_PRIVATE_PATH}.test(location.pathname)?null:p};`;
