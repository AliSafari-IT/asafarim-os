/**
 * Where this app lives on the public web. Share links, canonical links and Open Graph tags all use this one fixed
 * address, never the request's Host header: a link in a page must not depend on what a visitor sent, and a shared
 * link must always point at the real site whichever address was used to reach it.
 *
 * KNOWLEDGE_PUBLIC_ORIGIN overrides it (local development: http://localhost:4140). Anything that isn't a plain
 * http(s) origin is ignored.
 */
import manifest from "../platform.app";

/** Only if the manifest declares no primary domain, which this app's always has. */
const LAST_RESORT_HOST = "learn.asafarim.site";

export function publicOrigin(env: Record<string, string | undefined> = process.env): string {
  const override = env.KNOWLEDGE_PUBLIC_ORIGIN?.trim();
  if (override) {
    try {
      const url = new URL(override);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // not a URL: fall through to the real address
    }
  }
  return `https://${manifest.domains?.primary ?? LAST_RESORT_HOST}`;
}

/**
 * The origins a sign-in may come back to (Auth.js's redirect check, lib/auth.ts): `publicOrigin()` first, then, in
 * local development only, each http(s) origin in KNOWLEDGE_DEV_SIGNIN_ORIGINS (comma-separated).
 *
 * `pnpm dev` serves Knowledge twice, and identity registers both callbacks (scripts/dev/keys.mjs):
 *  - directly, http://localhost:4140: KNOWLEDGE_PUBLIC_ORIGIN (the canonical one: links, sign-out, unknown hosts);
 *  - through the dev gateway, http://knowledge.localhost:8080: KNOWLEDGE_DEV_SIGNIN_ORIGINS.
 * Both are written to .dev/app.env, so a sign-in returns to the address it started on, where its cookie is.
 * A production build (`next build`, NODE_ENV=production, as in production, QA and the e2e server) ignores
 * KNOWLEDGE_DEV_SIGNIN_ORIGINS: there, the only trusted origin is the configured public one.
 */
export function signInOrigins(env: Record<string, string | undefined> = process.env): string[] {
  const origins = [publicOrigin(env)];
  const extra = env.KNOWLEDGE_DEV_SIGNIN_ORIGINS?.trim();
  if (!extra) return origins;
  if (env.NODE_ENV === "production") {
    console.warn("KNOWLEDGE_DEV_SIGNIN_ORIGINS is ignored in a production build");
    return origins;
  }
  for (const raw of extra.split(",")) {
    try {
      const url = new URL(raw.trim());
      if ((url.protocol === "http:" || url.protocol === "https:") && !origins.includes(url.origin))
        origins.push(url.origin);
    } catch {
      // not a URL: ignored, like a malformed KNOWLEDGE_PUBLIC_ORIGIN
    }
  }
  return origins;
}

/** The public address of a published article. */
export function articleUrl(slug: string, origin: string = publicOrigin()): string {
  return `${origin}/articles/${slug}`;
}
