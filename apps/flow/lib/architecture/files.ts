/**
 * Which of a repository's files an analysis reads (#499), and what language a file is in. Pure: the
 * tree comes from lib/architecture/source.ts. Only files that describe how the code is put together are
 * read (manifests, compose files, proxy configs), never source code: they are small, and they say what
 * depends on what.
 */

export interface TreeEntry {
  path: string;
  type: "blob" | "tree";
  /** Bytes, when the host says (GitHub does, GitLab's tree doesn't). */
  size?: number;
}

/** Folders that hold generated, vendored or tooling files: skipped everywhere. */
export const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  "bin",
  "obj",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".idea",
  ".vscode",
  ".gradle",
  "Pods",
  "bower_components",
  "third_party",
  "testdata",
  "__snapshots__",
]);

/** The most files read per analysis, and the biggest one (when the size is known). */
export const MAX_FILES = 80;
export const MAX_FILE_BYTES = 512 * 1024;
/** Manifests deeper than this are left out (segments before the file name). */
export const MAX_DEPTH = 5;

export function isIgnored(path: string): boolean {
  return path.split("/").some((s) => IGNORED_DIRS.has(s));
}

/** What a file is to the analysis; undefined when it isn't read. Lower `rank` is read first. */
export type FileRole =
  | "readme"
  | "compose"
  | "package.json"
  | "pnpm-workspace"
  | "dockerfile"
  | "procfile"
  | "caddy"
  | "nginx"
  | "go.mod"
  | "cargo"
  | "pyproject"
  | "requirements"
  | "csproj"
  | "pom";

const RANK: Record<FileRole, number> = {
  compose: 0,
  "package.json": 1,
  "pnpm-workspace": 1,
  "go.mod": 2,
  cargo: 2,
  pyproject: 2,
  csproj: 2,
  pom: 2,
  procfile: 3,
  caddy: 3,
  nginx: 3,
  requirements: 4,
  dockerfile: 5,
  readme: 6,
};

export function roleOf(path: string): FileRole | undefined {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const lower = base.toLowerCase();
  if (/^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/.test(lower)) return "compose";
  if (lower === "package.json") return "package.json";
  if (lower === "pnpm-workspace.yaml") return "pnpm-workspace";
  if (lower === "dockerfile" || /^dockerfile\.[\w.-]+$/.test(lower) || /\.dockerfile$/.test(lower)) return "dockerfile";
  if (lower === "procfile") return "procfile";
  if (lower === "caddyfile" || lower.endsWith(".caddy") || lower.endsWith(".caddyfile")) return "caddy";
  if (/^nginx[\w.-]*\.conf$/.test(lower) || (lower.endsWith(".conf") && /(?:^|\/)(?:nginx|conf\.d)\//.test(path)))
    return "nginx";
  if (lower === "go.mod") return "go.mod";
  if (lower === "cargo.toml") return "cargo";
  if (lower === "pyproject.toml") return "pyproject";
  if (lower === "requirements.txt") return "requirements";
  if (lower.endsWith(".csproj") || lower.endsWith(".fsproj")) return "csproj";
  if (lower === "pom.xml") return "pom";
  if (/^readme(?:\.(?:md|markdown|rst|txt))?$/.test(lower) && !path.includes("/")) return "readme";
  return undefined;
}

/** The files to read, most telling first, at most MAX_FILES; and how many fitting ones were left out. */
export function pickFiles(tree: readonly TreeEntry[]): { paths: string[]; skipped: number } {
  const candidates = tree
    .filter((e) => e.type === "blob" && !isIgnored(e.path))
    .filter((e) => e.path.split("/").length - 1 <= MAX_DEPTH)
    .filter((e) => e.size === undefined || e.size <= MAX_FILE_BYTES)
    .map((e) => ({ path: e.path, role: roleOf(e.path) }))
    .filter((e): e is { path: string; role: FileRole } => e.role !== undefined)
    // Examples and tests describe other systems: read them last.
    .map((e) => ({ ...e, aside: /(?:^|\/)(?:examples?|samples?|tests?|e2e|fixtures?|docs?)\//i.test(e.path) }))
    .sort(
      (a, b) =>
        Number(a.aside) - Number(b.aside) ||
        RANK[a.role] - RANK[b.role] ||
        a.path.split("/").length - b.path.split("/").length ||
        a.path.localeCompare(b.path),
    );
  return {
    paths: candidates.slice(0, MAX_FILES).map((c) => c.path),
    skipped: Math.max(0, candidates.length - MAX_FILES),
  };
}

const LANGUAGES: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  py: "Python",
  go: "Go",
  rs: "Rust",
  java: "Java",
  kt: "Kotlin",
  kts: "Kotlin",
  scala: "Scala",
  cs: "C#",
  fs: "F#",
  vb: "Visual Basic",
  rb: "Ruby",
  php: "PHP",
  swift: "Swift",
  m: "Objective-C",
  c: "C",
  h: "C",
  cc: "C++",
  cpp: "C++",
  hpp: "C++",
  dart: "Dart",
  ex: "Elixir",
  exs: "Elixir",
  erl: "Erlang",
  clj: "Clojure",
  hs: "Haskell",
  lua: "Lua",
  r: "R",
  sql: "SQL",
  sh: "Shell",
  bash: "Shell",
  ps1: "PowerShell",
  vue: "Vue",
  svelte: "Svelte",
  astro: "Astro",
  css: "CSS",
  scss: "CSS",
  sass: "CSS",
  less: "CSS",
  html: "HTML",
  md: "Markdown",
  mdx: "Markdown",
  yml: "YAML",
  yaml: "YAML",
  json: "JSON",
  toml: "TOML",
  tf: "Terraform",
  proto: "Protocol Buffers",
  graphql: "GraphQL",
  gql: "GraphQL",
};

/** The language a file is written in, from its extension; "Other" when it isn't known. */
export function languageOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (/^dockerfile/i.test(base)) return "Dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "Other";
  return LANGUAGES[base.slice(dot + 1).toLowerCase()] ?? "Other";
}
