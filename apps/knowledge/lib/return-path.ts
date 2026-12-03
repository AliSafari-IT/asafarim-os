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
 * Auth.js's `redirect` callback for Knowledge, bound to the app's configured public origin (`publicOrigin()`, the
 * same origin identity's `redirect_uri` points at, so the only origin a completed sign-in can land on).
 *
 * Auth.js calls it more than once per sign-in: first with the requested `callbackUrl` (a path from `signInAction`),
 * then again with the value it stored in its callback-url cookie, which is this callback's own absolute result.
 * So it accepts:
 *  - a path, checked by {@link safeReturnPath};
 *  - an absolute URL on exactly the trusted origin (`<origin>/…`, a plain string prefix: no other scheme, host, port,
 *    user info or letter case), whose path, query and fragment are checked again the same way.
 * Everything else becomes `/`. The answer is always `<trusted origin><safe path>`: Auth.js's `baseUrl` is ignored,
 * because with `trustHost` it comes from the Host / X-Forwarded-Host headers.
 */
export function redirectWithin(trustedOrigin: string): (params: { url: string; baseUrl: string }) => string {
  const origin = new URL(trustedOrigin).origin;
  if (origin === "null") throw new Error("redirectWithin needs an http(s) origin");
  return ({ url }) => {
    const path = url.startsWith(`${origin}/`) ? url.slice(origin.length) : url;
    return `${origin}${safeReturnPath(path)}`;
  };
}
