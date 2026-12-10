/**
 * What an architecture analysis of a repository holds (#499): plain data, stored as JSON in
 * `repo_analyses.result` and drawn by the Architecture pages. Every name in it comes from the
 * repository's own files (paths, package and service names); nothing is the content of a file.
 */

/** What a component is, which decides its column, icon and label. */
export type ComponentKind = "edge" | "service" | "worker" | "data" | "messaging" | "external" | "library";

export const COMPONENT_KINDS: readonly ComponentKind[] = [
  "edge",
  "service",
  "worker",
  "data",
  "messaging",
  "external",
  "library",
];

/** How a dependency was found. */
export type EdgeVia =
  /** compose `depends_on` */
  | "depends_on"
  /** compose `links` */
  | "link"
  /** an environment value names the other service (a URL or a *_HOST) */
  | "env"
  /** a reverse proxy routes to it (Caddyfile, nginx) */
  | "proxy"
  /** a library the code imports talks to it (pg → PostgreSQL) */
  | "client"
  /** a package depends on another package of the repository */
  | "package";

export interface ArchNode {
  /** Unique in its graph; stable across analyses of the same files. */
  id: string;
  name: string;
  kind: ComponentKind;
  /** A grouping label: the top directory it lives in, or "infrastructure". */
  group: string;
  /** One sentence, made from what was found (never from a file's prose). */
  description: string;
  /** Short technology labels (Next.js, PostgreSQL, Go, …). */
  tech: string[];
  /** The repository files it was found in. */
  sources: string[];
}

/** `from` depends on `to`: arrows point to dependencies. */
export interface ArchEdge {
  from: string;
  to: string;
  via: EdgeVia;
  /** A short label: the protocol (postgres, http, redis) or the compose condition. */
  label?: string;
}

export interface Graph {
  nodes: ArchNode[];
  edges: ArchEdge[];
}

/** A folder of the repository, with what is under it. */
export interface TreeDir {
  name: string;
  path: string;
  /** Files under it, at any depth (ignored folders aside). */
  files: number;
  /** Files per language under it. */
  languages: Record<string, number>;
  dirs: TreeDir[];
  /** Folders left out to keep the tree readable. */
  moreDirs: number;
}

export interface SequenceStep {
  from: string;
  to: string;
  message: string;
  /** sync: a call that waits; async: fire and forget (publish); reply: the answer to a call. */
  kind: "sync" | "async" | "reply";
}

/** A behaviour diagram: participants (graph node ids, or "user") and the messages between them. */
export interface Sequence {
  id: string;
  title: string;
  summary: string;
  participants: string[];
  steps: SequenceStep[];
}

/** One deployment environment: a compose file (with its override), and the system it describes. */
export interface Environment {
  /** The compose file it is named after. */
  name: string;
  files: string[];
  system: Graph;
  startup: { stages: string[][]; cyclic: string[] };
  requestPaths: Sequence[];
}

export interface Architecture {
  version: 1;
  /** Components and the dependencies between them (the dependency explorer): the main environment's. */
  system: Graph;
  /**
   * When several compose files describe separate environments (dev, production, QA): each one, the main
   * one (`environment`, the largest) included. system, startup and requestPaths are the main one's.
   */
  environments?: Environment[];
  environment?: string;
  /** The repository's own packages and modules, and which depend on which. */
  packages: Graph;
  /** The folder tree, three levels deep. */
  structure: TreeDir;
  /** Files per language, most first. */
  languages: { name: string; files: number }[];
  /** Behaviour: the order components start in (compose depends_on), stage by stage. */
  startup: { stages: string[][]; cyclic: string[] };
  /** Behaviour: how a request travels from each entry point through what it depends on. */
  requestPaths: Sequence[];
  /** The repository files read. */
  sources: string[];
  /** What the reader should know: something was cut, a kind of file isn't understood. */
  notes: string[];
  stats: { files: number; dirs: number; filesRead: number };
}

/** The AI's behaviour diagrams, stored apart from the analysis (repo_analyses.behaviour). */
export interface InferredBehaviour {
  flows: Sequence[];
  model: string;
}
