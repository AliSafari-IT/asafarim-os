/**
 * P2c (AUTH-P2-R01 § 4): where a browser may land after signing in. Only a path on this site, in one unambiguous
 * form, so no later decoding or normalisation (Next's router, Auth.js, a proxy, the browser) can turn it into another
 * origin. Anything else falls back to the home page. Never a URL, and never built from forwarded-host input.
 */

/** Longer than any page this app links to; a longer value is not a page of ours. */
export const RETURN_PATH_MAX = 1024;

/**
 * Refused, beyond "must be a same-site path":
 *  - `//` or `/\` at the start (a protocol-relative URL to another host);
 *  - any backslash (some parsers treat it as `/`);
 *  - control characters and whitespace (they can split or hide what the path is);
 *  - an encoded slash, backslash or percent sign (`%2F`, `%5C`, `%25`, any case): `/%2F%2Fevil` is a local path
 *    to us, but one decode later it is `//evil`. Rejecting them means no decode can ever produce a separator;
 *  - over {@link RETURN_PATH_MAX} characters.
 */
const AMBIGUOUS = /[\\\s\p{Cc}]|%(?:2f|5c|25)/iu; // \p{Cc}: every control character, C0, DEL and C1

export function safeReturnPath(value: unknown, fallback = "/"): string {
  if (typeof value !== "string" || value.length === 0 || value.length > RETURN_PATH_MAX) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || AMBIGUOUS.test(value)) return fallback;
  // The WHATWG parser must agree that it is a path on the same origin, and must not rewrite it (e.g. `/a/../b`
  // normalises to `/b`: harmless, but we keep only values that are already in their final form).
  try {
    const base = "https://knowledge.invalid";
    const url = new URL(value, base);
    if (url.origin !== base) return fallback;
    if (url.pathname + url.search + url.hash !== value) return fallback;
  } catch {
    return fallback;
  }
  return value;
}

/**
 * Auth.js's `redirect` callback for Knowledge. Auth.js's default also accepts an absolute URL on the request's own
 * origin, and with `trustHost` that origin comes from the Host / X-Forwarded-Host headers. Knowledge only ever asks
 * for a path (`signInAction`), so every absolute URL is refused here and the path is checked again; the result is
 * the request's base plus a safe path.
 */
export function redirectToSafePath({ url, baseUrl }: { url: string; baseUrl: string }): string {
  return `${baseUrl.replace(/\/$/, "")}${safeReturnPath(url)}`;
}
