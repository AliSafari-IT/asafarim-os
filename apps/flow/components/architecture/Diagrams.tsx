/**
 * The Architecture page's static diagrams (#499), rendered on the server: a sequence diagram (SVG), the
 * folder tree, the startup stages, and the component table (the explorer's content for the keyboard and
 * screen readers). Colours are the OS theme's tokens (app/architecture/architecture.css).
 */
import { USER } from "@/lib/architecture/behaviour";
import type { ArchNode, Graph, Sequence, TreeDir } from "@/lib/architecture/types";
import { KIND_LABEL, KindIcon } from "./KindIcon";

const COL = 168;
const HEAD = 44;
const ROW = 38;

const nameOf = (byId: Map<string, ArchNode>, id: string) => (id === USER ? "User" : (byId.get(id)?.name ?? id));

/** One sequence diagram: participants across the top, lifelines down, one row per message. */
export function SequenceDiagram({ seq, graph }: { seq: Sequence; graph: Graph }) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const x = (id: string) => seq.participants.indexOf(id) * COL + COL / 2;
  const width = seq.participants.length * COL;
  const height = HEAD + 24 + seq.steps.length * ROW + 16;
  const mid = `seq-${seq.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  return (
    <figure className="arch-seq" data-testid="arch-sequence">
      <figcaption>
        <strong>{seq.title}</strong>
        {seq.summary ? <span className="muted"> {seq.summary}</span> : null}
      </figcaption>
      <div className="arch-seq-scroll">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`${seq.title}: ${seq.steps
            .map((s) => `${nameOf(byId, s.from)} to ${nameOf(byId, s.to)}: ${s.message}`)
            .join("; ")}`}
        >
          <defs>
            <marker
              id={`${mid}-solid`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="8"
              markerHeight="8"
              orient="auto-start-reverse"
            >
              <path d="M0 0L10 5L0 10z" className="arch-seq-head" />
            </marker>
            <marker
              id={`${mid}-open`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="8"
              markerHeight="8"
              orient="auto-start-reverse"
            >
              <path d="M0 0L10 5L0 10" fill="none" className="arch-seq-open" />
            </marker>
          </defs>
          {seq.participants.map((p) => {
            const n = byId.get(p);
            return (
              <g key={p}>
                <rect
                  x={x(p) - COL / 2 + 8}
                  y={4}
                  width={COL - 16}
                  height={HEAD - 10}
                  rx={8}
                  className={`arch-seq-box kind-${n?.kind ?? "user"}`}
                />
                <text x={x(p)} y={4 + (HEAD - 10) / 2 + 5} textAnchor="middle" className="arch-seq-name">
                  {truncate(nameOf(byId, p), 20)}
                </text>
                <line x1={x(p)} y1={HEAD} x2={x(p)} y2={height - 8} className="arch-seq-life" />
              </g>
            );
          })}
          {seq.steps.map((s, i) => {
            const y = HEAD + 24 + i * ROW;
            const x1 = x(s.from);
            const x2 = x(s.to);
            const dir = x2 > x1 ? 1 : -1;
            return (
              <g key={i} className={`arch-seq-msg ${s.kind}`}>
                <line
                  x1={x1 + dir * 4}
                  y1={y}
                  x2={x2 - dir * 4}
                  y2={y}
                  markerEnd={`url(#${mid}-${s.kind === "sync" ? "solid" : "open"})`}
                />
                <text x={(x1 + x2) / 2} y={y - 7} textAnchor="middle" className="arch-seq-label">
                  {truncate(s.message, Math.max(12, Math.floor((Math.abs(x2 - x1) - 10) / 6.5)))}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </figure>
  );
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The folder tree: each folder with its file count, a bar against its parent, and its languages. */
export function StructureTree({ root }: { root: TreeDir }) {
  return (
    <div className="arch-tree" data-testid="arch-structure">
      <TreeRow dir={root} parentFiles={root.files} depth={0} />
    </div>
  );
}

function TreeRow({ dir, parentFiles, depth }: { dir: TreeDir; parentFiles: number; depth: number }) {
  const share = parentFiles ? Math.max(2, Math.round((dir.files / parentFiles) * 100)) : 0;
  const summary = (
    <span className="arch-tree-row">
      <span className="arch-tree-name mono">{depth === 0 ? dir.name : `${dir.name}/`}</span>
      <span className="arch-tree-bar" aria-hidden="true">
        <span style={{ width: `${share}%` }} />
      </span>
      <span className="arch-tree-count">
        {dir.files} file{dir.files === 1 ? "" : "s"}
      </span>
      <span className="arch-tree-langs muted">{Object.keys(dir.languages).slice(0, 3).join(", ")}</span>
    </span>
  );
  if (!dir.dirs.length) return <div className="arch-tree-leaf">{summary}</div>;
  return (
    <details open={depth < 1}>
      <summary>{summary}</summary>
      <div className="arch-tree-children">
        {dir.dirs.map((d) => (
          <TreeRow key={d.path} dir={d} parentFiles={dir.files} depth={depth + 1} />
        ))}
        {dir.moreDirs ? <p className="muted hint">and {dir.moreDirs} more folders</p> : null}
      </div>
    </details>
  );
}

/** Compose start order: stage by stage, left to right. */
export function StartupStages({ stages, cyclic, graph }: { stages: string[][]; cyclic: string[]; graph: Graph }) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const needs = (id: string) =>
    graph.edges
      .filter((e) => e.from === id && (e.via === "depends_on" || e.via === "link"))
      .map((e) => `${nameOf(byId, e.to)}${e.label ? ` (${e.label})` : ""}`);
  return (
    <div data-testid="arch-startup">
      <ol className="arch-stages">
        {stages.map((stage, i) => (
          <li key={i} className="arch-stage">
            <h3>Stage {i + 1}</h3>
            <ul>
              {stage.map((id) => {
                const n = byId.get(id);
                const waits = needs(id);
                return (
                  <li key={id} className={`arch-chip kind-${n?.kind ?? "service"}`}>
                    {n ? <KindIcon kind={n.kind} size={16} /> : null}
                    <span>
                      <strong>{nameOf(byId, id)}</strong>
                      {waits.length ? <span className="muted hint">waits for {waits.join(", ")}</span> : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>
      {cyclic.length ? (
        <p className="notice bad">
          These wait for each other in a cycle, so compose can&apos;t start them:{" "}
          {cyclic.map((c) => nameOf(byId, c)).join(", ")}.
        </p>
      ) : null}
    </div>
  );
}

/** The graph as a table: what each component is, what it depends on and what uses it. */
export function GraphTable({ graph, caption }: { graph: Graph; caption: string }) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return (
    <details className="arch-table">
      <summary>{caption}</summary>
      <table>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Kind</th>
            <th scope="col">Group</th>
            <th scope="col">Depends on</th>
            <th scope="col">Used by</th>
          </tr>
        </thead>
        <tbody>
          {graph.nodes.map((n) => (
            <tr key={n.id}>
              <th scope="row">{n.name}</th>
              <td>{KIND_LABEL[n.kind]}</td>
              <td>{n.group}</td>
              <td>
                {graph.edges
                  .filter((e) => e.from === n.id)
                  .map((e) => `${byId.get(e.to)?.name ?? e.to}${e.label ? ` (${e.label})` : ""}`)
                  .join(", ") || "–"}
              </td>
              <td>
                {graph.edges
                  .filter((e) => e.to === n.id)
                  .map((e) => byId.get(e.from)?.name ?? e.from)
                  .join(", ") || "–"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
