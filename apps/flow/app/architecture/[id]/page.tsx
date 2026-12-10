import { notFound } from "next/navigation";
import { deleteAnalysisAction, inferBehaviourAction } from "@/app/actions";
import { GraphTable, SequenceDiagram, StartupStages, StructureTree } from "@/components/architecture/Diagrams";
import { Explorer } from "@/components/architecture/Explorer";
import { PendingSubmit } from "@/components/architecture/PendingSubmit";
import { ErrorNotice, Unavailable } from "@/components/Notice";
import { Shell } from "@/components/Shell";
import { repoPageUrl } from "@/lib/architecture/repo-url";
import { getAnalysis } from "@/lib/architecture/store";
import { db } from "@/lib/db";
import { at } from "@/lib/format";
import { availability, type Unavailable as AiUnavailable } from "@/lib/generate/service";
import { pageAccess } from "@/lib/page";
import "../architecture.css";

export const dynamic = "force-dynamic";

const VIEWS = [
  { key: "system", label: "System architecture" },
  { key: "packages", label: "Packages" },
  { key: "structure", label: "Structure" },
  { key: "startup", label: "Startup order" },
  { key: "requests", label: "Request paths" },
  { key: "behaviour", label: "Behaviour (AI)" },
] as const;
type View = (typeof VIEWS)[number]["key"];

const AI_UNAVAILABLE: Record<AiUnavailable, string> = {
  switch_off: "AI is turned off for Flow. An admin can turn it on in Settings.",
  not_configured: "AI isn't set up on this server.",
  paused: "Flow is paused, so nothing is sent out.",
  cooling_down: "The AI hasn't been answering; try again in a few minutes.",
};

/** One analysis: its diagrams, one view at a time (?view=). */
export default async function AnalysisPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const access = await pageAccess("flow.architecture.analyze");
  if (!access.ok) {
    return (
      <Shell current="/architecture">
        <Unavailable message={access.message} />
      </Shell>
    );
  }
  const { id } = await params;
  const { view: rawView, env: rawEnv, error, permission } = await searchParams;
  const pool = await db();
  const a = await getAnalysis(pool, id);
  if (!a) notFound();
  const view: View = VIEWS.some((v) => v.key === rawView) ? (rawView as View) : "system";
  const r = a.result;
  // Several compose environments: the one asked for (?env=), else the main one.
  const env = r.environments?.find((e) => e.name === rawEnv) ?? r.environments?.find((e) => e.name === r.environment);
  const system = env?.system ?? r.system;
  const startup = env?.startup ?? r.startup;
  const paths = env?.requestPaths ?? r.requestPaths;
  const envQuery = env && env.name !== r.environment ? `&env=${encodeURIComponent(env.name)}` : "";
  const totalFiles = r.languages.reduce((s, l) => s + l.files, 0) || 1;
  const ai = view === "behaviour" ? await availability(pool) : undefined;
  const repoUrl = repoPageUrl(a.host, a.repo, a.commit);
  const subtitle = `${a.repo} / ${a.ref}`;

  return (
    <Shell current="/architecture" wide>
      <div className="arch-page">
        <p className="muted">
          <a href="/architecture">Architecture</a> / {a.repo}
        </p>
        <div className="page-head">
          <h1>{a.repo}</h1>
          <form action={deleteAnalysisAction}>
            <input type="hidden" name="analysisId" value={a.id} />
            <button type="submit" className="secondary small" data-testid="arch-delete">
              Delete analysis
            </button>
          </form>
        </div>
        <p className="muted arch-meta" data-testid="arch-meta">
          {a.host === "github" ? "GitHub" : "GitLab"} · {a.private ? "private" : "public"} ·{" "}
          <span className="mono">{a.ref}</span> @{" "}
          <a className="mono" href={repoUrl} rel="noreferrer noopener">
            {a.commit.slice(0, 8)}
          </a>{" "}
          · analysed {at(a.createdAt)}
        </p>
        <ul className="arch-stats">
          <li>
            <strong>{r.system.nodes.length}</strong> components
          </li>
          <li>
            <strong>{r.system.edges.length}</strong> dependencies
          </li>
          <li>
            <strong>{r.packages.nodes.length}</strong> packages
          </li>
          <li>
            <strong>{r.stats.files}</strong> files in <strong>{r.stats.dirs}</strong> folders
          </li>
          <li>
            <strong>{r.stats.filesRead}</strong> manifests read
          </li>
        </ul>
        {r.languages.length ? (
          <div className="arch-langs" aria-label="Languages by number of files">
            <div className="arch-langbar" aria-hidden="true">
              {r.languages.map((l, i) => (
                <span
                  key={l.name}
                  className={`lang-${i % 8}`}
                  style={{ width: `${(l.files / totalFiles) * 100}%` }}
                  title={`${l.name}: ${l.files}`}
                />
              ))}
            </div>
            <ul>
              {r.languages.slice(0, 8).map((l, i) => (
                <li key={l.name}>
                  <span className={`dot lang-${i % 8}`} aria-hidden="true" /> {l.name}{" "}
                  <span className="muted">{Math.round((l.files / totalFiles) * 100)}%</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <ErrorNotice error={error} permission={permission} />
        {r.notes.map((n) => (
          <p key={n} className="notice warn" data-testid="arch-note">
            {n}
          </p>
        ))}

        {r.environments && ["system", "startup", "requests"].includes(view) ? (
          <form method="get" className="arch-env" data-testid="arch-env">
            <input type="hidden" name="view" value={view} />
            <label htmlFor="arch-env-select">Environment</label>
            <select id="arch-env-select" name="env" defaultValue={env?.name}>
              {r.environments.map((e) => (
                <option key={e.name} value={e.name}>
                  {e.name} ({e.system.nodes.length} components)
                </option>
              ))}
            </select>
            <button type="submit" className="secondary small">
              Show
            </button>
          </form>
        ) : null}
        <nav className="arch-views" aria-label="Diagrams">
          {VIEWS.map((v) => (
            <a
              key={v.key}
              href={`/architecture/${a.id}?view=${v.key}${envQuery}`}
              aria-current={v.key === view ? "page" : undefined}
              data-testid={`arch-view-${v.key}`}
            >
              {v.label}
            </a>
          ))}
        </nav>

        {view === "system" ? (
          <>
            <Explorer
              key={`system:${env?.name ?? ""}`}
              graph={system}
              title="System architecture"
              subtitle={`${subtitle} / dependency explorer`}
              noun="component"
            />
            <GraphTable graph={system} caption="Components as a table" />
          </>
        ) : null}
        {view === "packages" ? (
          <>
            <Explorer
              key="packages"
              graph={r.packages}
              title="Package dependencies"
              subtitle={`${subtitle} / the repository's own packages`}
              noun="package"
            />
            <GraphTable graph={r.packages} caption="Packages as a table" />
          </>
        ) : null}
        {view === "structure" ? (
          <section className="card">
            <h2>Structure</h2>
            <p className="muted hint">
              Folders three levels deep, largest first, with the files under each (generated and vendored folders such
              as node_modules, dist and vendor are left out).
            </p>
            <StructureTree root={r.structure} />
          </section>
        ) : null}
        {view === "startup" ? (
          <section className="card">
            <h2>Startup order</h2>
            <p className="muted hint">
              The order compose starts services in: each stage waits for what it depends on (depends_on, links) in an
              earlier one.
            </p>
            {startup.stages.length ? (
              <StartupStages stages={startup.stages} cyclic={startup.cyclic} graph={system} />
            ) : (
              <p className="muted" data-testid="arch-startup-none">
                No compose services that depend on each other were found, so there is no start order to show.
              </p>
            )}
          </section>
        ) : null}
        {view === "requests" ? (
          <section>
            <h2>Request paths</h2>
            <p className="muted hint">
              From each entry point, the components a request can reach, in call order. Derived from compose, proxies
              and client libraries, not from reading the code: a path shows what a component depends on, not that every
              request goes through all of it.
            </p>
            {paths.length ? (
              paths.map((s) => <SequenceDiagram key={s.id} seq={s} graph={system} />)
            ) : (
              <p className="muted">No entry point with dependencies was found.</p>
            )}
          </section>
        ) : null}
        {view === "behaviour" ? (
          <section>
            <h2>Behaviour (AI)</h2>
            <p className="muted hint">
              An AI (Anthropic Claude) reads this analysis (component names, kinds, technologies, dependencies, the top
              folders) and the start of the README, and describes the main runtime flows as sequence diagrams. Nothing
              else from the repository is sent. Check them against the code before relying on them.
            </p>
            {a.behaviour ? (
              <>
                <p className="muted hint" data-testid="arch-ai-meta">
                  Inferred by {a.behaviour.model}
                  {a.behaviourAt ? `, ${at(a.behaviourAt)}` : ""}.
                </p>
                {a.behaviour.flows.map((s) => (
                  <SequenceDiagram key={s.id} seq={s} graph={r.system.nodes.length ? r.system : r.packages} />
                ))}
              </>
            ) : null}
            {ai && !ai.ok ? (
              <p className="notice" role="status" data-testid="arch-ai-unavailable">
                {AI_UNAVAILABLE[ai.reason]}
              </p>
            ) : null}
            <form action={inferBehaviourAction} className="card" data-testid="arch-ai-form">
              <input type="hidden" name="analysisId" value={a.id} />
              <PendingSubmit
                label={a.behaviour ? "Ask again" : "Infer behaviour with AI"}
                pendingLabel="Asking the AI…"
                hint="Counts towards the AI limits (5 an hour, 20 a day)."
                pendingHint="The AI is reading the outline; this can take up to a minute."
                disabled={!ai?.ok}
                testId="arch-ai-submit"
              />
            </form>
          </section>
        ) : null}

        <details className="arch-sources-all">
          <summary>Files read ({r.sources.length})</summary>
          <ul className="mono">
            {r.sources.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </details>
      </div>
    </Shell>
  );
}
