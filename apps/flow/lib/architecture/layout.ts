/**
 * Where the dependency explorer puts each component, and what depends on what (#499). Pure, so the
 * client draws it and the tests check it.
 *
 *   byKind     columns by what a component is: entry points, services, stores and brokers, workers
 *              (workers on the right, their arrows pointing back at the stores they use).
 *   layered    "Auto arrange": columns by dependency depth: what nothing depends on on the left, every
 *              component one column right of the furthest thing that depends on it.
 *
 * Within a column, rows follow the average row of each component's neighbours (two sweeps), which keeps
 * most arrows short and straight.
 */
import type { ComponentKind, Graph } from "./types";

export const NODE_WIDTH = 232;
export const NODE_HEIGHT = 84;
export const COLUMN_GAP = 140;
export const ROW_GAP = 48;

export interface Point {
  x: number;
  y: number;
}

const KIND_COLUMN: Record<ComponentKind, number> = {
  edge: 0,
  service: 1,
  library: 1,
  data: 2,
  messaging: 2,
  external: 2,
  worker: 3,
};

/** Components that depend on `id`, directly or through others (upstream). */
export function dependentsOf(g: Graph, id: string): Set<string> {
  const into = new Map<string, string[]>();
  for (const e of g.edges) into.set(e.to, [...(into.get(e.to) ?? []), e.from]);
  const out = new Set<string>();
  const queue = [id];
  while (queue.length) {
    for (const from of into.get(queue.shift()!) ?? []) {
      if (from === id || out.has(from)) continue;
      out.add(from);
      queue.push(from);
    }
  }
  return out;
}

/** Components `id` depends on, directly or through others (downstream). */
export function dependenciesOf(g: Graph, id: string): Set<string> {
  const from = new Map<string, string[]>();
  for (const e of g.edges) from.set(e.from, [...(from.get(e.from) ?? []), e.to]);
  const out = new Set<string>();
  const queue = [id];
  while (queue.length) {
    for (const to of from.get(queue.shift()!) ?? []) {
      if (to === id || out.has(to)) continue;
      out.add(to);
      queue.push(to);
    }
  }
  return out;
}

/** The components most depended on (directly or not), for the "What depends on…" shortcuts. */
export function mostDependedOn(g: Graph, count = 2): { id: string; dependents: number }[] {
  return g.nodes
    .map((n) => ({ id: n.id, dependents: dependentsOf(g, n.id).size }))
    .filter((x) => x.dependents > 0)
    .sort((a, b) => b.dependents - a.dependents || a.id.localeCompare(b.id))
    .slice(0, count);
}

/** Positions from a column per component: rows ordered by neighbours, columns spaced evenly. */
function place(g: Graph, column: Map<string, number>): Map<string, Point> {
  const cols = [...new Set(column.values())].sort((a, b) => a - b);
  const index = new Map(cols.map((c, i) => [c, i]));
  const members = new Map<number, string[]>();
  for (const n of g.nodes) {
    const c = index.get(column.get(n.id) ?? 0)!;
    members.set(c, [...(members.get(c) ?? []), n.id]);
  }
  const neighbours = new Map<string, string[]>();
  for (const e of g.edges) {
    neighbours.set(e.from, [...(neighbours.get(e.from) ?? []), e.to]);
    neighbours.set(e.to, [...(neighbours.get(e.to) ?? []), e.from]);
  }
  const row = new Map<string, number>();
  for (const list of members.values()) list.forEach((id, i) => row.set(id, i));
  for (let sweep = 0; sweep < 2; sweep++) {
    for (const [, list] of [...members].sort((a, b) => a[0] - b[0])) {
      const score = (id: string) => {
        const ns = (neighbours.get(id) ?? []).filter((n) => row.has(n));
        return ns.length ? ns.reduce((s, n) => s + row.get(n)!, 0) / ns.length : row.get(id)!;
      };
      const scored = list.map((id) => ({ id, s: score(id) }));
      scored.sort((a, b) => a.s - b.s || a.id.localeCompare(b.id));
      list.splice(0, list.length, ...scored.map((x) => x.id));
      list.forEach((id, i) => row.set(id, i));
    }
  }
  // Columns are centred on the tallest one.
  const tallest = Math.max(1, ...[...members.values()].map((l) => l.length));
  const out = new Map<string, Point>();
  for (const [c, list] of members) {
    const offset = ((tallest - list.length) * (NODE_HEIGHT + ROW_GAP)) / 2;
    list.forEach((id, i) =>
      out.set(id, { x: c * (NODE_WIDTH + COLUMN_GAP), y: Math.round(offset + i * (NODE_HEIGHT + ROW_GAP)) }),
    );
  }
  return out;
}

/** Columns by kind (the explorer's first view). */
export function byKind(g: Graph): Map<string, Point> {
  return place(g, new Map(g.nodes.map((n) => [n.id, KIND_COLUMN[n.kind]])));
}

/** Columns by dependency depth (Auto arrange); a cycle is cut where it is found. */
export function layered(g: Graph): Map<string, Point> {
  const ids = new Set(g.nodes.map((n) => n.id));
  const into = new Map<string, string[]>();
  for (const e of g.edges) if (ids.has(e.from) && ids.has(e.to)) into.set(e.to, [...(into.get(e.to) ?? []), e.from]);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (id: string): number => {
    const have = depth.get(id);
    if (have !== undefined) return have;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const d = Math.max(-1, ...(into.get(id) ?? []).map(visit)) + 1;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  for (const n of g.nodes) visit(n.id);
  return place(g, depth);
}
