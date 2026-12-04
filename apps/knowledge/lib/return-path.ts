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
 * The return path a sign-in page may continue to, from Auth.js's `callbackUrl` query (`pages.signIn` gets an absolute
 * URL there: `<origin>/<path>`). An absolute URL counts only on exactly one of the trusted origins (a plain prefix, as
 * in {@link redirectWithin}); its path, like a bare path, must pass {@link safeReturnPath}. Anything else is `/`.
 */
export function signInReturnPath(value: unknown, trustedOrigins: readonly string[]): string {
  if (typeof value !== "string") return "/";
  const from = trustedOrigins.find((o) => value.startsWith(`${o}/`));
  return safeReturnPath(from ? value.slice(from.length) : value);
}

/** The origin of an http(s) URL, or null. */
function httpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Auth.js's `redirect` callback for Knowledge, bound to an explicit list of trusted origins (`signInOrigins()`):
 * the first is the canonical one (`publicOrigin()`).
 *
 * Which origin: Auth.js derives the OIDC `redirect_uri`, and so where the session cookie is set, from the request
 * (`baseUrl`; with `trustHost`, from the Host / X-Forwarded-Host headers). The answer stays on that origin only when
 * it is exactly one of the trusted ones, so the post-sign-in page is where the cookie is; any other base (a forged
 * or unconfigured host) gets the canonical origin, never its own.
 *
 * Which path: Auth.js calls this more than once per sign-in: first with the requested `callbackUrl` (a path from
 * `signInAction`), then again with the value it stored in its callback-url cookie, which is this callback's own
 * absolute result. So it accepts:
 *  - a path, checked by {@link safeReturnPath};
 *  - an absolute URL on exactly a trusted origin (`<origin>/…`, a plain string prefix: no other scheme, host, port,
 *    user info or letter case), whose path, query and fragment are checked again the same way.
 * Everything else becomes `/`.
 */
export function redirectWithin(
  trustedOrigins: readonly string[],
): (params: { url: string; baseUrl: string }) => string {
  const origins = trustedOrigins.map((o) => {
    const origin = httpOrigin(o);
    if (!origin) throw new Error(`redirectWithin needs http(s) origins, got ${JSON.stringify(o)}`);
    return origin;
  });
  const canonical = origins[0];
  if (!canonical) throw new Error("redirectWithin needs at least one origin");
  return ({ url, baseUrl }) => {
    const base = httpOrigin(baseUrl);
    const origin = base && origins.includes(base) ? base : canonical;
    const from = origins.find((o) => url.startsWith(`${o}/`));
    return `${origin}${safeReturnPath(from ? url.slice(from.length) : url)}`;
  };
}
