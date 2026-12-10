"use client";
/**
 * The dependency explorer (#499): a repository's components (or packages) on a React Flow canvas,
 * arrows pointing to dependencies. Find a component; Inspect one for its details; Highlight dependents
 * lights the selected component and everything that depends on it, directly or not, and dims the rest;
 * "What depends on…" jumps to the most depended-on ones. Drag to arrange, Auto arrange lays it out by
 * dependency depth, the reset button goes back to columns by kind. Nothing here is saved.
 *
 * The same data is also on the page as a table (components/architecture/Tables.tsx), for the keyboard
 * and screen readers.
 */
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position as Side,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { byKind, dependentsOf, layered, mostDependedOn, NODE_HEIGHT, NODE_WIDTH } from "@/lib/architecture/layout";
import type { ArchNode, Graph } from "@/lib/architecture/types";
import { KIND_LABEL, KindIcon } from "./KindIcon";

interface CardData extends Record<string, unknown> {
  node: ArchNode;
  deps: number;
  dim: boolean;
  lit: boolean;
  onInspect: (id: string) => void;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const ComponentCard = memo(function ComponentCard({ data, selected }: NodeProps<Node<CardData>>) {
  const n = data.node;
  return (
    <div
      className={`arch-node kind-${n.kind}${data.dim ? " dim" : ""}${data.lit ? " lit" : ""}${selected ? " selected" : ""}`}
      style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}
      data-testid="arch-node"
      data-node-id={n.id}
    >
      <Handle type="target" position={Side.Left} id="l" isConnectable={false} />
      <Handle type="target" position={Side.Right} id="r" isConnectable={false} />
      <Handle type="source" position={Side.Left} id="l" isConnectable={false} />
      <Handle type="source" position={Side.Right} id="r" isConnectable={false} />
      <div className="arch-node-head">
        <span className="arch-kind">{KIND_LABEL[n.kind]}</span>
        <span className="arch-group">{n.group}</span>
      </div>
      <div className="arch-node-body">
        <span className="arch-node-icon">
          <KindIcon kind={n.kind} />
        </span>
        <strong title={n.name}>{n.name}</strong>
      </div>
      <div className="arch-node-foot">
        <span>{plural(data.deps, "dependency", "dependencies")}</span>
        <button type="button" className="nodrag linkish" onClick={() => data.onInspect(n.id)}>
          Inspect <span aria-hidden="true">→</span>
        </button>
      </div>
    </div>
  );
});

const nodeTypes = { component: ComponentCard };

export interface ExplorerProps {
  graph: Graph;
  title: string;
  subtitle: string;
  /** "service" for the system, "package" for packages: the words the controls use. */
  noun: "component" | "package";
}

export function Explorer(props: ExplorerProps) {
  return (
    <ReactFlowProvider>
      <ExplorerInner {...props} />
    </ReactFlowProvider>
  );
}

function ExplorerInner({ graph, title, subtitle, noun }: ExplorerProps) {
  const rf = useReactFlow();
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const depCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of graph.edges) m.set(e.from, (m.get(e.from) ?? 0) + 1);
    return m;
  }, [graph]);
  const shortcuts = useMemo(() => mostDependedOn(graph, 2), [graph]);

  const [selected, setSelected] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(false);
  const [details, setDetails] = useState(false);

  const inspect = useCallback((id: string) => {
    setSelected(id);
    setDetails(true);
  }, []);

  const initial = useMemo(() => {
    const at = byKind(graph);
    return graph.nodes.map((n): Node<CardData> => ({
      id: n.id,
      type: "component",
      position: at.get(n.id) ?? { x: 0, y: 0 },
      data: { node: n, deps: depCount.get(n.id) ?? 0, dim: false, lit: false, onInspect: inspect },
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    }));
  }, [graph, depCount, inspect]);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<CardData>>(initial);

  const lit = useMemo(
    () => (highlight && selected ? new Set([selected, ...dependentsOf(graph, selected)]) : null),
    [highlight, selected, graph],
  );

  useEffect(() => {
    setNodes((nds) =>
      nds.map((n) => {
        const dim = lit ? !lit.has(n.id) : false;
        const isLit = lit ? lit.has(n.id) : false;
        const sel = n.id === selected;
        return n.data.dim === dim && n.data.lit === isLit && n.selected === sel
          ? n
          : { ...n, selected: sel, data: { ...n.data, dim, lit: isLit } };
      }),
    );
  }, [lit, selected, setNodes]);

  const edges = useMemo(() => {
    const x = new Map(nodes.map((n) => [n.id, n.position.x]));
    return graph.edges.map((e): Edge => {
      const forward = (x.get(e.to) ?? 0) >= (x.get(e.from) ?? 0);
      const on = lit ? lit.has(e.from) && lit.has(e.to) : selected ? e.from === selected || e.to === selected : false;
      const dim = lit ? !on : false;
      return {
        id: `${e.from}→${e.to}`,
        source: e.from,
        target: e.to,
        sourceHandle: forward ? "r" : "l",
        targetHandle: forward ? "l" : "r",
        className: `arch-edge${on ? " on" : ""}${dim ? " dim" : ""}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        ...(on && e.label ? { label: e.label, labelBgPadding: [4, 2] as [number, number] } : {}),
        focusable: false,
      };
    });
  }, [graph, nodes, lit, selected]);

  const arrange = (positions: Map<string, { x: number; y: number }>) => {
    setNodes((nds) => nds.map((n) => ({ ...n, position: positions.get(n.id) ?? n.position })));
    requestAnimationFrame(() => void rf.fitView({ duration: 300, padding: 0.12 }));
  };

  const focus = (id: string) => {
    inspect(id);
    requestAnimationFrame(() => void rf.fitView({ nodes: [{ id }], duration: 400, maxZoom: 1.1, padding: 0.6 }));
  };

  const current = selected ? byId.get(selected) : undefined;
  const sorted = useMemo(() => [...graph.nodes].sort((a, b) => a.name.localeCompare(b.name)), [graph]);
  const nouns = noun === "package" ? "packages" : "components";

  if (!graph.nodes.length)
    return (
      <p className="muted" data-testid="arch-empty">
        No {nouns} were found in this repository&apos;s manifests.
      </p>
    );

  return (
    <section className="arch-explorer" aria-label={title} data-testid="arch-explorer">
      <div className="arch-bar">
        <div>
          <h2>{title}</h2>
          <p className="muted">{subtitle}</p>
        </div>
        <div className="arch-tools">
          <button
            type="button"
            className="ghost icon-only"
            onClick={() => {
              setHighlight(false);
              setSelected(null);
              arrange(byKind(graph));
            }}
            title="Back to columns by kind"
            aria-label="Back to columns by kind"
            data-testid="arch-reset"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v4.5h4.5" />
            </svg>
          </button>
          <button type="button" onClick={() => arrange(layered(graph))} data-testid="arch-auto-arrange">
            Auto arrange
          </button>
        </div>
      </div>

      <div className="arch-controls">
        <label className="visually-hidden" htmlFor={`find-${noun}`}>
          Find a {noun}
        </label>
        <select
          id={`find-${noun}`}
          value={selected ?? ""}
          onChange={(ev) => (ev.target.value ? focus(ev.target.value) : setSelected(null))}
          data-testid="arch-find"
        >
          <option value="">Find a {noun}</option>
          {sorted.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} ({KIND_LABEL[n.kind]})
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`toggle${highlight ? " on" : ""}`}
          aria-pressed={highlight}
          onClick={() => setHighlight((h) => !h)}
          data-testid="arch-highlight"
        >
          Highlight dependents
        </button>
      </div>

      <div className="arch-controls">
        {shortcuts.length ? <strong className="arch-what">What depends on…</strong> : null}
        {shortcuts.map((s) => (
          <button
            key={s.id}
            type="button"
            className="chip"
            onClick={() => {
              setHighlight(true);
              focus(s.id);
            }}
            data-testid="arch-shortcut"
          >
            {byId.get(s.id)?.name}
          </button>
        ))}
        <button
          type="button"
          className="linkish"
          onClick={() => {
            setHighlight(false);
            setSelected(null);
          }}
          data-testid="arch-clear"
        >
          Clear highlight
        </button>
        <span className="arch-status muted" role="status" data-testid="arch-status">
          {lit
            ? `${plural(lit.size - 1, "upstream dependent", "upstream dependents")}`
            : "Trace direct and indirect dependencies."}
        </span>
      </div>

      <div className="arch-hint">
        <span className="muted">Drag to arrange. Arrows point to dependencies.</span>
        <button
          type="button"
          className="ghost"
          aria-pressed={details}
          onClick={() => setDetails((d) => !d)}
          disabled={!current}
          data-testid="arch-details-toggle"
        >
          Details
        </button>
      </div>

      <div className="arch-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onNodeClick={(_, n) => {
            setSelected(n.id);
          }}
          onPaneClick={() => {
            if (!highlight) setSelected(null);
          }}
          nodesConnectable={false}
          edgesFocusable={false}
          fitView
          fitViewOptions={{ padding: 0.12 }}
          minZoom={0.2}
          maxZoom={1.8}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={24} />
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
        {details && current ? (
          <Details node={current} graph={graph} byId={byId} onClose={() => setDetails(false)} onPick={focus} />
        ) : null}
      </div>
    </section>
  );
}

function Details({
  node,
  graph,
  byId,
  onClose,
  onPick,
}: {
  node: ArchNode;
  graph: Graph;
  byId: Map<string, ArchNode>;
  onClose: () => void;
  onPick: (id: string) => void;
}) {
  const deps = graph.edges.filter((e) => e.from === node.id);
  const users = graph.edges.filter((e) => e.to === node.id);
  const upstream = dependentsOf(graph, node.id).size;
  return (
    <aside className="arch-details" aria-label={`${node.name} details`} data-testid="arch-details">
      <div className="arch-details-head">
        <h3>{node.name}</h3>
        <button type="button" className="ghost icon-only" onClick={onClose} aria-label="Close details">
          ×
        </button>
      </div>
      <p className="muted">{node.description}</p>
      <dl>
        <dt>Kind</dt>
        <dd>{KIND_LABEL[node.kind]}</dd>
        <dt>Group</dt>
        <dd>{node.group}</dd>
        {node.tech.length ? (
          <>
            <dt>Technology</dt>
            <dd>{node.tech.join(", ")}</dd>
          </>
        ) : null}
        <dt>Depends on</dt>
        <dd>{plural(deps.length, "component", "components")}</dd>
        <dt>Upstream dependents</dt>
        <dd data-testid="arch-upstream">{upstream}</dd>
      </dl>
      {deps.length ? (
        <>
          <h4>Direct dependencies</h4>
          <ul className="arch-links">
            {deps.map((e) => {
              const t = byId.get(e.to);
              return t ? (
                <li key={e.to}>
                  <button type="button" className="linkish" onClick={() => onPick(e.to)}>
                    <KindIcon kind={t.kind} size={16} /> {t.name}
                    {e.label ? <span className="muted"> · {e.label}</span> : null} <span aria-hidden="true">→</span>
                  </button>
                </li>
              ) : null;
            })}
          </ul>
        </>
      ) : null}
      {users.length ? (
        <>
          <h4>Used directly by</h4>
          <ul className="arch-links">
            {users.map((e) => {
              const f = byId.get(e.from);
              return f ? (
                <li key={e.from}>
                  <button type="button" className="linkish" onClick={() => onPick(e.from)}>
                    <KindIcon kind={f.kind} size={16} /> {f.name} <span aria-hidden="true">→</span>
                  </button>
                </li>
              ) : null;
            })}
          </ul>
        </>
      ) : null}
      <h4>Found in</h4>
      <ul className="arch-sources mono">
        {node.sources.slice(0, 6).map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ul>
      <p className="muted hint">
        Highlight dependents to trace which {node.kind === "library" ? "packages" : "components"} rely on this one,
        including indirect connections.
      </p>
    </aside>
  );
}
