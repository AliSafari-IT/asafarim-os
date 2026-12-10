/**
 * The repository a person asks to analyse (#499): exactly
 *
 *   https://github.com/<owner>/<repo>
 *   https://gitlab.com/<group>[/<subgroup>…]/<project>
 *
 * with an optional trailing slash or `.git`, and nothing else: the same host rules as an issue URL
 * (lib/generate/issue-url.ts): no other host, port, userinfo, query, fragment, encoded or dot segment.
 * The branch or tag is a separate field (parseGitRef). Nothing here fetches.
 */

export type RepoRef = { host: "github"; owner: string; repo: string } | { host: "gitlab"; project: string };

export const MAX_REPO_URL_LENGTH = 2048;

const GITHUB_PATH = /^\/([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/([A-Za-z0-9._-]{1,100})\/?$/;
const GITLAB_SEGMENT = "[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}";
const GITLAB_PATH = new RegExp(`^/((?:${GITLAB_SEGMENT}/){1,20}${GITLAB_SEGMENT})/?$`);
const MAX_GITLAB_PROJECT_PATH = 255;
/** GitLab's own routes under a group are never a project. */
const GITLAB_RESERVED = new Set(["-", "groups", "users", "explore", "dashboard", "help", "admin", "api"]);

const badSegment = (s: string) => /^\.+$/.test(s) || /\.(?:git|atom)$/i.test(s);
const hasControl = (s: string) => [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/** The repository the URL names, or undefined when it isn't one of the two forms. */
export function parseRepoUrl(raw: unknown): RepoRef | undefined {
  if (typeof raw !== "string") return undefined;
  let text = raw.trim();
  if (!text || text.length > MAX_REPO_URL_LENGTH || /[\s\\%#?]/.test(text) || hasControl(text)) return undefined;
  // `git clone` URLs end in .git: the repository is the same.
  text = text.replace(/\.git\/?$/i, "");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return undefined;
  if (text.toLowerCase() !== `${url.origin}${url.pathname}`.toLowerCase()) return undefined;
  if (text.slice(url.origin.length) !== url.pathname) return undefined;

  if (url.hostname === "github.com") {
    const m = GITHUB_PATH.exec(url.pathname);
    if (!m || badSegment(m[2]!)) return undefined;
    return { host: "github", owner: m[1]!, repo: m[2]! };
  }
  if (url.hostname === "gitlab.com") {
    const m = GITLAB_PATH.exec(url.pathname);
    if (!m || m[1]!.length > MAX_GITLAB_PROJECT_PATH) return undefined;
    const segments = m[1]!.split("/");
    if (segments.some(badSegment) || GITLAB_RESERVED.has(segments[0]!.toLowerCase())) return undefined;
    return { host: "gitlab", project: m[1]! };
  }
  return undefined;
}

/**
 * A branch, tag or commit to read: "" means the default branch (undefined back); null when it isn't a
 * name git allows (no `..`, `@{`, leading or trailing `/`, `//`, `.lock` ending, control characters).
 */
export function parseGitRef(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return null;
  const ref = raw.trim();
  if (!ref) return undefined;
  if (
    ref.length > 200 ||
    !/^[A-Za-z0-9._/-]+$/.test(ref) ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.startsWith("-") ||
    ref.endsWith(".") ||
    /\.lock(?:\/|$)/.test(ref) ||
    ref.split("/").some((s) => s.startsWith("."))
  )
    return null;
  return ref;
}

/** The repository's path: owner/repo, or the GitLab project path. */
export function repoPath(ref: RepoRef): string {
  return ref.host === "github" ? `${ref.owner}/${ref.repo}` : ref.project;
}

/** The repository's page, rebuilt from its ids (never a URL anyone typed). */
export function repoPageUrl(host: "github" | "gitlab", repo: string, commit?: string): string {
  if (host === "github") return `https://github.com/${repo}${commit ? `/tree/${commit}` : ""}`;
  return `https://gitlab.com/${repo}${commit ? `/-/tree/${commit}` : ""}`;
}
