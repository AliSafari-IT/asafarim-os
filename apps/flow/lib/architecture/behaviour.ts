/**
 * Behaviour diagrams derived from the system graph (#499), without an AI: for each entry point (an edge
 * component, or a component nothing depends on), the path a request takes through what it depends on,
 * as a sequence diagram. A call to a service or a store waits for its answer (sync, then a reply); a
 * message to a broker doesn't (async). Depth-first, each component visited once per diagram, so a
 * diagram reads like the nested calls of one request.
 */
import type { ArchEdge, ArchNode, Graph, Sequence, SequenceStep } from "./types";

export const MAX_PATHS = 6;
export const MAX_STEPS = 32;
export const MAX_DEPTH = 5;
export const USER = "user";

function messageOf(edge: ArchEdge, to: ArchNode): { message: string; kind: "sync" | "async" } {
  const label = edge.label && !["healthy", "started", "completed_successfully"].includes(edge.label) ? edge.label : "";
  switch (to.kind) {
    case "messaging":
      return { message: label ? `publish (${label})` : "publish", kind: "async" };
    case "data":
      return { message: label ? `read / write (${label})` : "read / write", kind: "sync" };
    case "external":
      return { message: label ? `call (${label})` : "call", kind: "sync" };
    default:
      return { message: label && label !== "http" ? `request (${label})` : "HTTP request", kind: "sync" };
  }
}

/** The entry points: edge components; else components that nothing depends on but that depend on something. */
export function entryPoints(g: Graph): ArchNode[] {
  const edges = g.nodes.filter((n) => n.kind === "edge");
  if (edges.length) {
    // An edge component behind another (an app behind the proxy) isn't an entry of its own.
    const behindEdge = new Set(g.edges.filter((e) => edges.some((n) => n.id === e.from)).map((e) => e.to));
    const front = edges.filter((n) => !behindEdge.has(n.id));
    return (front.length ? front : edges).slice(0, MAX_PATHS);
  }
  const hasDependents = new Set(g.edges.map((e) => e.to));
  const hasDeps = new Set(g.edges.map((e) => e.from));
  return g.nodes
    .filter((n) => !hasDependents.has(n.id) && hasDeps.has(n.id) && n.kind !== "library")
    .slice(0, MAX_PATHS);
}

export function requestPaths(g: Graph): Sequence[] {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const out = new Map<string, ArchEdge[]>();
  for (const e of g.edges) out.set(e.from, [...(out.get(e.from) ?? []), e]);
  // Services first, then stores, then brokers: the order a handler usually works in.
  const order = (e: ArchEdge) =>
    ({ edge: 0, service: 1, worker: 2, data: 3, external: 4, messaging: 5, library: 6 })[
      byId.get(e.to)?.kind ?? "library"
    ];
  for (const list of out.values()) list.sort((a, b) => order(a) - order(b) || a.to.localeCompare(b.to));

  const sequences: Sequence[] = [];
  for (const entry of entryPoints(g)) {
    const steps: SequenceStep[] = [];
    const participants = [USER, entry.id];
    const visited = new Set([entry.id]);
    const walk = (from: string, depth: number) => {
      if (depth >= MAX_DEPTH) return;
      for (const e of out.get(from) ?? []) {
        if (steps.length >= MAX_STEPS - 1 || visited.has(e.to)) continue;
        const to = byId.get(e.to);
        if (!to) continue;
        visited.add(e.to);
        if (!participants.includes(e.to)) participants.push(e.to);
        const { message, kind } = messageOf(e, to);
        steps.push({ from, to: e.to, message, kind });
        walk(e.to, depth + 1);
        if (kind === "sync")
          steps.push({
            from: e.to,
            to: from,
            message: to.kind === "data" ? "rows / value" : "response",
            kind: "reply",
          });
      }
    };
    steps.push({ from: USER, to: entry.id, message: entry.kind === "edge" ? "request" : "start", kind: "sync" });
    walk(entry.id, 0);
    steps.push({ from: entry.id, to: USER, message: entry.kind === "edge" ? "response" : "done", kind: "reply" });
    if (steps.length <= 2) continue;
    sequences.push({
      id: `path:${entry.id}`,
      title: `Request through ${entry.name}`,
      summary: `What ${entry.name} depends on, in the order a request reaches it (from compose, proxies and client libraries; not from reading the code).`,
      participants,
      steps,
    });
  }
  return sequences;
}
