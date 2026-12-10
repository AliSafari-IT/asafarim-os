/**
 * Read a repository for an architecture analysis (#499), through lib/egress like every call Flow makes:
 * HTTPS to the API host only (api.github.com, gitlab.com), pinned DNS, no redirect, 1 MiB per answer.
 *
 *   GitHub  GET /repos/<o>/<r>                         the default branch, private or not
 *           GET /repos/<o>/<r>/commits/<ref>           the commit (pinned: every later read uses its sha)
 *           GET /repos/<o>/<r>/git/trees/<sha>?recursive=1
 *               (too big for 1 MiB: the tree folder by folder, breadth first, within MAX_TREE_REQUESTS)
 *           each file lib/architecture/files.ts picks: public, GET raw.githubusercontent.com/<o>/<r>/<sha>/<path>
 *           (no token, and not counted against the API's hourly limit); private, GET /repos/<o>/<r>/contents/
 *           <path>?ref=<sha> (raw) with the token
 *   GitLab  GET /api/v4/projects/<id>, …/repository/commits/<ref>, …/repository/tree?recursive=true
 *           (100 a page, at most MAX_TREE_PAGES), …/repository/files/<path>/raw?ref=<sha>
 *
 * A token is optional (public repositories need none); it goes in a request header only and is never
 * part of what this returns. A file that can't be read (too big, gone) is skipped and counted.
 */
import type { EgressRequest, EgressResponse } from "../egress/egress";
import { EgressError } from "../egress/egress";
import type { Queryable } from "../settings";
import { isIgnored, pickFiles, type TreeEntry } from "./files";
import type { RepoRef } from "./repo-url";

export const GITHUB_API_HOST = "api.github.com";
/** A public repository's files: not counted against the API's limit (60 an hour without a token). */
export const GITHUB_RAW_HOST = "raw.githubusercontent.com";
export const GITLAB_HOST = "gitlab.com";
export const MAX_TREE_ENTRIES = 50_000;
export const MAX_TREE_REQUESTS = 60;
export const MAX_TREE_PAGES = 50;
/** Files read at the same time. */
export const CONCURRENCY = 4;

export interface RepoSnapshot {
  host: "github" | "gitlab";
  repo: string;
  /** The branch or tag asked for, or the default branch. */
  ref: string;
  commit: string;
  private: boolean;
  tree: TreeEntry[];
  /** The tree was cut (the host's own limit, or ours). */
  treeTruncated: boolean;
  files: Map<string, string>;
  /** Files that fit but weren't read: over MAX_FILES, or unreadable. */
  skippedFiles: number;
}

export type RepoFetchErrorCode =
  /** 401, 403, 404, 410: missing, or private without a token that can read it. */
  | "no_access"
  /** The branch, tag or commit doesn't exist. */
  | "ref_not_found"
  /** The repository has no commits. */
  | "empty"
  /** The host redirected: the repository was renamed or moved (redirects are never followed). */
  | "moved"
  /** The host's rate limit (GitHub: 60 API requests an hour without a token). */
  | "rate_limited"
  /** Flow is paused (Settings `paused_all`). */
  | "paused"
  /** The host failed, limited us, or answered too much, too slowly or not as expected. */
  | "unavailable";

export class RepoFetchError extends Error {
  constructor(
    readonly code: RepoFetchErrorCode,
    /** The egress or HTTP detail, for the log (never content). */
    readonly detail?: string,
  ) {
    super(`Repository fetch ${code}${detail ? ` (${detail})` : ""}`);
    this.name = "RepoFetchError";
  }
}

export interface RepoEgress {
  request(q: Queryable, req: EgressRequest): Promise<EgressResponse>;
}

export interface FetchRepoDeps {
  egress: RepoEgress;
  db: Queryable;
  token?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface Host {
  headers: Record<string, string>;
  allow: { host: string }[];
}

function hostOf(ref: RepoRef, token: string | undefined): Host {
  if (ref.host === "github")
    return {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "asafarim-flow",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      allow: [{ host: GITHUB_API_HOST }],
    };
  return {
    headers: {
      Accept: "application/json",
      "User-Agent": "asafarim-flow",
      ...(token ? { "PRIVATE-TOKEN": token } : {}),
    },
    allow: [{ host: GITLAB_HOST }],
  };
}

/** One GET; HTTP errors become RepoFetchErrors (404 → `notFound`, so a missing ref can say so). */
async function get(
  deps: FetchRepoDeps,
  host: Host,
  url: string,
  connector: string,
  opts: { accept?: string; notFound?: RepoFetchErrorCode } = {},
): Promise<EgressResponse> {
  let res: EgressResponse;
  try {
    res = await deps.egress.request(deps.db, {
      method: "GET",
      url,
      headers: opts.accept ? { ...host.headers, Accept: opts.accept } : host.headers,
      allow: host.allow,
      call: { connector },
    });
  } catch (err) {
    if (err instanceof EgressError) {
      if (err.code === "paused_all") throw new RepoFetchError("paused", err.code);
      if (err.code === "redirect_refused") throw new RepoFetchError("moved", err.code);
      throw new RepoFetchError("unavailable", err.code);
    }
    throw new RepoFetchError("unavailable", "request_failed");
  }
  if ((res.status === 403 && res.headers["x-ratelimit-remaining"] === "0") || res.status === 429)
    throw new RepoFetchError("rate_limited", `http_${res.status}`);
  if (res.status === 404 && opts.notFound) throw new RepoFetchError(opts.notFound, "http_404");
  if (res.status === 409 || res.status === 422)
    throw new RepoFetchError(opts.notFound ?? "empty", `http_${res.status}`);
  if ([401, 403, 404, 410].includes(res.status)) throw new RepoFetchError("no_access", `http_${res.status}`);
  if (res.status < 200 || res.status >= 300) throw new RepoFetchError("unavailable", `http_${res.status}`);
  return res;
}

function json(res: EgressResponse): unknown {
  try {
    return JSON.parse(res.body.toString("utf8"));
  } catch {
    throw new RepoFetchError("unavailable", "not_json");
  }
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** Run `fn` over `items`, CONCURRENCY at a time. */
async function pool<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}

/** Read the picked files; a file that can't be read is skipped (paused and rate limits still stop all). */
async function readFiles(
  paths: readonly string[],
  read: (path: string) => Promise<string>,
): Promise<{ files: Map<string, string>; failed: number }> {
  const files = new Map<string, string>();
  let failed = 0;
  await pool(paths, async (path) => {
    try {
      files.set(path, await read(path));
    } catch (err) {
      if (err instanceof RepoFetchError && (err.code === "paused" || err.code === "rate_limited")) throw err;
      failed++;
    }
  });
  // Keep the order they were picked in.
  return { files: new Map(paths.filter((p) => files.has(p)).map((p) => [p, files.get(p)!])), failed };
}

async function fetchGitHub(
  ref: Extract<RepoRef, { host: "github" }>,
  gitRef: string | undefined,
  deps: FetchRepoDeps,
): Promise<RepoSnapshot> {
  const host = hostOf(ref, deps.token);
  const base = `https://${GITHUB_API_HOST}/repos/${ref.owner}/${ref.repo}`;
  const meta = json(await get(deps, host, base, "architecture.github.repo"));
  if (!isRecord(meta) || typeof meta.default_branch !== "string") throw new RepoFetchError("unavailable", "bad_repo");
  const branch = gitRef ?? meta.default_branch;
  const shaRes = await get(deps, host, `${base}/commits/${encodeURIComponent(branch)}`, "architecture.github.commit", {
    accept: "application/vnd.github.sha",
    notFound: gitRef ? "ref_not_found" : "empty",
  });
  const commit = shaRes.body.toString("utf8").trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new RepoFetchError("unavailable", "bad_commit");

  let tree: TreeEntry[] = [];
  let truncated = false;
  try {
    const t = json(
      await get(deps, host, `${base}/git/trees/${commit}?recursive=1`, "architecture.github.tree", {
        notFound: "empty",
      }),
    );
    if (!isRecord(t) || !Array.isArray(t.tree)) throw new RepoFetchError("unavailable", "bad_tree");
    tree = treeOfGitHub(t.tree, "");
    truncated = t.truncated === true;
  } catch (err) {
    // A tree over 1 MiB: walk it folder by folder instead.
    if (!(err instanceof RepoFetchError && err.detail === "response_too_large")) throw err;
    ({ tree, truncated } = await walkGitHub(deps, host, base, commit));
  }
  if (tree.length > MAX_TREE_ENTRIES) {
    tree = tree.slice(0, MAX_TREE_ENTRIES);
    truncated = true;
  }

  const picked = pickFiles(tree);
  const isPrivate = meta.private !== false;
  const raw: Host = { headers: { "User-Agent": "asafarim-flow" }, allow: [{ host: GITHUB_RAW_HOST }] };
  const { files, failed } = await readFiles(picked.paths, async (path) =>
    (isPrivate
      ? await get(deps, host, `${base}/contents/${encodePath(path)}?ref=${commit}`, "architecture.github.file", {
          accept: "application/vnd.github.raw+json",
        })
      : await get(
          deps,
          raw,
          `https://${GITHUB_RAW_HOST}/${ref.owner}/${ref.repo}/${commit}/${encodePath(path)}`,
          "architecture.github.raw",
        )
    ).body.toString("utf8"),
  );
  return {
    host: "github",
    repo: `${ref.owner}/${ref.repo}`,
    ref: branch,
    commit,
    private: isPrivate,
    tree,
    treeTruncated: truncated,
    files,
    skippedFiles: picked.skipped + failed,
  };
}

function treeOfGitHub(list: unknown[], prefix: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const e of list) {
    if (!isRecord(e) || typeof e.path !== "string") continue;
    const type = e.type === "tree" ? "tree" : e.type === "blob" ? "blob" : undefined;
    if (!type) continue; // submodules (commit)
    const path = prefix ? `${prefix}/${e.path}` : e.path;
    out.push({ path, type, ...(typeof e.size === "number" ? { size: e.size } : {}) });
  }
  return out;
}

/** The tree one folder at a time, breadth first, ignored folders skipped, within MAX_TREE_REQUESTS. */
async function walkGitHub(
  deps: FetchRepoDeps,
  host: Host,
  base: string,
  commit: string,
): Promise<{ tree: TreeEntry[]; truncated: boolean }> {
  const tree: TreeEntry[] = [];
  const queue: { sha: string; path: string }[] = [{ sha: commit, path: "" }];
  let requests = 0;
  while (queue.length && requests < MAX_TREE_REQUESTS && tree.length < MAX_TREE_ENTRIES) {
    const { sha, path } = queue.shift()!;
    requests++;
    let t: unknown;
    try {
      t = json(await get(deps, host, `${base}/git/trees/${sha}`, "architecture.github.tree"));
    } catch (err) {
      if (err instanceof RepoFetchError && err.detail === "response_too_large") continue;
      throw err;
    }
    if (!isRecord(t) || !Array.isArray(t.tree)) continue;
    for (const e of t.tree) {
      if (!isRecord(e) || typeof e.path !== "string") continue;
      const full = path ? `${path}/${e.path}` : e.path;
      if (e.type === "tree") {
        tree.push({ path: full, type: "tree" });
        if (typeof e.sha === "string" && !isIgnored(full)) queue.push({ sha: e.sha, path: full });
      } else if (e.type === "blob") {
        tree.push({ path: full, type: "blob", ...(typeof e.size === "number" ? { size: e.size } : {}) });
      }
    }
  }
  return { tree, truncated: queue.length > 0 };
}

async function fetchGitLab(
  ref: Extract<RepoRef, { host: "gitlab" }>,
  gitRef: string | undefined,
  deps: FetchRepoDeps,
): Promise<RepoSnapshot> {
  const host = hostOf(ref, deps.token);
  const base = `https://${GITLAB_HOST}/api/v4/projects/${encodeURIComponent(ref.project)}`;
  const meta = json(await get(deps, host, base, "architecture.gitlab.project"));
  if (!isRecord(meta)) throw new RepoFetchError("unavailable", "bad_project");
  if (typeof meta.default_branch !== "string" && !gitRef) throw new RepoFetchError("empty");
  const branch = gitRef ?? String(meta.default_branch);
  const c = json(
    await get(deps, host, `${base}/repository/commits/${encodeURIComponent(branch)}`, "architecture.gitlab.commit", {
      notFound: gitRef ? "ref_not_found" : "empty",
    }),
  );
  const commit = isRecord(c) && typeof c.id === "string" ? c.id : "";
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new RepoFetchError("unavailable", "bad_commit");

  const tree: TreeEntry[] = [];
  let page = 1;
  let truncated = false;
  for (;;) {
    const res = await get(
      deps,
      host,
      `${base}/repository/tree?recursive=true&per_page=100&page=${page}&ref=${commit}`,
      "architecture.gitlab.tree",
    );
    const list = json(res);
    if (!Array.isArray(list)) throw new RepoFetchError("unavailable", "bad_tree");
    for (const e of list) {
      if (!isRecord(e) || typeof e.path !== "string") continue;
      if (e.type === "tree" || e.type === "blob") tree.push({ path: e.path, type: e.type });
    }
    const next = Number(res.headers["x-next-page"]);
    if (!Number.isSafeInteger(next) || next <= page) break;
    if (page >= MAX_TREE_PAGES || tree.length >= MAX_TREE_ENTRIES) {
      truncated = true;
      break;
    }
    page = next;
  }

  const picked = pickFiles(tree);
  const { files, failed } = await readFiles(picked.paths, async (path) =>
    (
      await get(
        deps,
        host,
        `${base}/repository/files/${encodeURIComponent(path)}/raw?ref=${commit}`,
        "architecture.gitlab.file",
      )
    ).body.toString("utf8"),
  );
  return {
    host: "gitlab",
    repo: ref.project,
    ref: branch,
    commit,
    private: meta.visibility !== "public",
    tree,
    treeTruncated: truncated,
    files,
    skippedFiles: picked.skipped + failed,
  };
}

/** The repository's tree and the files worth reading, at one commit; a RepoFetchError when it can't. */
export function fetchRepo(ref: RepoRef, gitRef: string | undefined, deps: FetchRepoDeps): Promise<RepoSnapshot> {
  return ref.host === "github" ? fetchGitHub(ref, gitRef, deps) : fetchGitLab(ref, gitRef, deps);
}
