import { useId } from "react";

function FlowMark() {
  return (
    <svg viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <path
        d="M7 10h10c9 0 5 20 14 20h3M7 30h10c9 0 5-20 14-20h3"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <circle cx="7" cy="10" r="4" fill="currentColor" />
      <circle cx="7" cy="30" r="4" fill="currentColor" />
    </svg>
  );
}

/** Static SVG geometry stays readable when motion is paused or reduced. */
function WorkflowDiagram() {
  const id = useId();
  return (
    <svg className="flow-workflow-svg" viewBox="0 0 680 440" role="img" aria-labelledby={`${id}-title ${id}-desc`}>
      <title id={`${id}-title`}>From a study note to a GitHub issue</title>
      <desc id={`${id}-desc`}>
        Docs emits a note event. Flow requests a draft, waits for your approval, then asks Docs to create the GitHub
        issue. This is an illustrative workflow, not live activity.
      </desc>
      <defs>
        <pattern id={`${id}-grid`} width="24" height="24" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="1" fill="currentColor" opacity=".13" />
        </pattern>
      </defs>
      <rect width="680" height="440" fill={`url(#${id}-grid)`} />
      <g className="flow-wires">
        <path d="M180 104H275Q300 104 300 129V183" />
        <path d="M380 218H465Q490 218 490 243V290" />
        <path d="M490 350V382H180Q155 382 155 357V330" />
      </g>
      <g className="flow-signals">
        <path d="M180 104H275Q300 104 300 129V183" />
        <path d="M380 218H465Q490 218 490 243V290" />
        <path d="M490 350V382H180Q155 382 155 357V330" />
      </g>
      <g className="flow-svg-node">
        <rect x="40" y="64" width="170" height="80" rx="14" />
        <text x="60" y="94" className="flow-svg-kicker">
          DOCS · TRIGGER
        </text>
        <text x="60" y="122">
          A note with #issue
        </text>
      </g>
      <g className="flow-svg-node flow-svg-primary">
        <rect x="220" y="178" width="170" height="80" rx="14" />
        <text x="240" y="209" className="flow-svg-kicker">
          FLOW · ORCHESTRATE
        </text>
        <text x="240" y="237">
          Request a draft
        </text>
      </g>
      <g className="flow-svg-node">
        <rect x="410" y="280" width="220" height="70" rx="14" />
        <text x="430" y="308" className="flow-svg-kicker">
          YOU · DECIDE
        </text>
        <text x="430" y="333">
          Review &amp; approve
        </text>
      </g>
      <g className="flow-svg-node">
        <rect x="40" y="260" width="200" height="70" rx="14" />
        <text x="60" y="288" className="flow-svg-kicker">
          DOCS · COMPLETE
        </text>
        <text x="60" y="313">
          Create GitHub issue
        </text>
      </g>
      <text x="395" y="105" className="flow-svg-note">
        One connected process.
      </text>
      <text x="395" y="130" className="flow-svg-note">
        You stay in control.
      </text>
      <circle className="flow-beacon" cx="610" cy="300" r="5" />
    </svg>
  );
}

function EcosystemDiagram() {
  const id = useId();
  return (
    <svg className="flow-ecosystem-svg" viewBox="0 0 640 340" role="img" aria-labelledby={`${id}-title ${id}-desc`}>
      <title id={`${id}-title`}>Flow coordinates independent ASafariM OS apps through events</title>
      <desc id={`${id}-desc`}>
        App events travel through the OS event bus to Flow. Flow publishes requests and waits for outcome events.
        Identity and permissions are shared platform services; each app owns its data.
      </desc>
      <g className="flow-wires">
        <path d="M110 105V170H530V105M320 170V105M320 170V235" />
      </g>
      <g className="flow-signals">
        <path d="M110 105V170H320V235" />
        <path d="M320 235V170H530V105" />
      </g>
      {[
        { x: 30, label: "Docs", sub: "Notes & issues" },
        { x: 240, label: "OS apps", sub: "Their own data" },
        { x: 450, label: "OS apps", sub: "Their own logic" },
      ].map((n) => (
        <g className="flow-svg-node" key={n.x}>
          <rect x={n.x} y="35" width="160" height="70" rx="12" />
          <text x={n.x + 80} y="65" textAnchor="middle">
            {n.label}
          </text>
          <text x={n.x + 80} y="88" textAnchor="middle" className="flow-svg-kicker">
            {n.sub}
          </text>
        </g>
      ))}
      <text x="435" y="202" className="flow-svg-kicker">
        OS EVENT BUS
      </text>
      <g className="flow-svg-node flow-svg-primary">
        <rect x="220" y="235" width="200" height="70" rx="14" />
        <text x="320" y="264" textAnchor="middle">
          Flow
        </text>
        <text x="320" y="289" textAnchor="middle" className="flow-svg-kicker">
          COORDINATE · WAIT · TRACK
        </text>
      </g>
    </svg>
  );
}

/** An illustrative architecture, as the explorer draws it: what depends on postgres, directly and through others. */
function ArchitectureDiagram() {
  const id = useId();
  const nodes = [
    { x: 30, y: 40, kicker: "EDGE", name: "Caddy", lit: true },
    { x: 240, y: 40, kicker: "SERVICE", name: "web", lit: true },
    { x: 240, y: 140, kicker: "SERVICE", name: "api", lit: true },
    { x: 240, y: 240, kicker: "WORKER", name: "worker", lit: true },
    { x: 450, y: 90, kicker: "DATA", name: "postgres", primary: true },
    { x: 450, y: 210, kicker: "MESSAGING", name: "nats" },
  ];
  return (
    <svg className="flow-ecosystem-svg" viewBox="0 0 640 330" role="img" aria-labelledby={`${id}-title ${id}-desc`}>
      <title id={`${id}-title`}>An architecture diagram drawn from a repository</title>
      <desc id={`${id}-desc`}>
        Caddy routes to web and api. Web calls api. Api and a worker use postgres and nats. Postgres is selected: api
        and the worker depend on it directly, web and Caddy through api. An illustration, not a real repository.
      </desc>
      <g className="flow-wires">
        <path d="M190 68H240" />
        <path d="M190 68C215 68 215 168 240 168" />
        <path d="M320 96V140" />
        <path d="M400 168C425 168 425 118 450 118" />
        <path d="M400 168C425 168 425 238 450 238" />
        <path d="M400 268C430 268 420 118 450 118" />
        <path d="M400 268C425 268 425 238 450 238" />
      </g>
      <g className="flow-signals">
        <path d="M400 168C425 168 425 118 450 118" />
        <path d="M400 268C430 268 420 118 450 118" />
        <path d="M320 96V140" />
      </g>
      {nodes.map((n) => (
        <g
          key={n.name}
          className={`flow-svg-node${n.primary ? " flow-svg-primary" : ""}${n.lit ? " flow-svg-lit" : ""}`}
        >
          <rect x={n.x} y={n.y} width="160" height="56" rx="12" />
          <text x={n.x + 16} y={n.y + 22} className="flow-svg-kicker">
            {n.kicker}
          </text>
          <text x={n.x + 16} y={n.y + 44}>
            {n.name}
          </text>
        </g>
      ))}
      <text x="30" y="318" className="flow-svg-note">
        What depends on postgres? 4 components.
      </text>
    </svg>
  );
}

export function Homepage({ signIn, tools }: { signIn: React.ReactNode; tools: React.ReactNode }) {
  return (
    <div className="flow-home" data-testid="signin" lang="en">
      <a className="flow-skip" href="#flow-main">
        Skip to content
      </a>
      <header className="flow-header">
        <a className="flow-brand" href="#">
          <span>
            <FlowMark />
          </span>
          Flow <small>ASafariM OS</small>
        </a>
        <nav aria-label="Homepage">
          <a href="#how-it-works">How it works</a>
          <a href="#why-flow">Why Flow</a>
          <a href="#architecture">Architecture</a>
          <a href="#questions">FAQs</a>
        </nav>
        <div className="flow-tools">{tools}</div>
      </header>
      <div className="flow-motion-control">
        <label>
          <input type="checkbox" className="flow-motion-toggle" /> Pause diagram animations
        </label>
      </div>
      <main id="flow-main" className="flow-main">
        <section className="flow-hero" aria-labelledby="flow-title">
          <div className="flow-hero-copy">
            <p className="flow-eyebrow">THE CONNECTION BETWEEN YOUR APPS</p>
            <h1 id="flow-title">
              Good ideas deserve
              <br />
              <em>to keep moving.</em>
            </h1>
            <p className="flow-lead">
              Turn the work happening across ASafariM OS into a connected process. Flow brings the steps together, keeps
              decisions in your hands, and makes every run visible.
            </p>
            <div className="flow-actions">
              {signIn}
              <a className="flow-secondary" href="#how-it-works">
                Explore the workflow
              </a>
            </div>
            <p className="flow-access">Your ASafariM account. Your assigned permissions.</p>
          </div>
          <figure className="flow-hero-visual">
            <div className="flow-visual-bar">
              <span>FROM IDEA TO ACTION</span>
              <span className="flow-example">Illustrative workflow</span>
            </div>
            <WorkflowDiagram />
            <figcaption>Apps do the work. Flow connects the steps.</figcaption>
          </figure>
        </section>
        <div className="flow-principles">
          <span>Event-driven by design</span>
          <span>Human approval where it matters</span>
          <span>A visible history of every run</span>
        </div>
        <section id="how-it-works" className="flow-section">
          <div className="flow-section-heading">
            <p className="flow-eyebrow">A REAL WORKFLOW</p>
            <h2>
              A thought in Docs.
              <br />A next step in GitHub.
            </h2>
            <p>
              Capture the idea once. Let a workflow carry the context forward, with a deliberate pause before anything
              is published.
            </p>
          </div>
          <div className="flow-steps">
            {[
              ["Capture the idea", "Add #issue to a study note in Docs. Its event gives Flow the starting signal."],
              ["Prepare the draft", "Flow asks Docs to prepare an issue draft and waits for the result."],
              ["Make the call", "Review the title, body and labels. Edit, approve or reject the draft in Flow."],
              ["Close the loop", "After approval, Docs creates the GitHub issue. Flow records the outcome of the run."],
            ].map(([title, body]) => (
              <article key={title}>
                <span className="flow-step-icon" aria-hidden="true" />
                <h3>{title}</h3>
                <p>{body}</p>
              </article>
            ))}
          </div>
          <p className="flow-inline-note">
            For public repositories, approval also requires acknowledging that the issue will be public.
          </p>
        </section>
        <section id="why-flow" className="flow-section flow-os">
          <div>
            <p className="flow-eyebrow">PART OF SOMETHING CONNECTED</p>
            <h2>
              Independent apps.
              <br />
              Shared momentum.
            </h2>
            <p>
              ASafariM OS gives apps a common foundation. Flow adds coordination: when something happens in one app, a
              workflow can guide what happens next.
            </p>
            <p>
              Apps keep ownership of their data and business logic. Flow connects OS apps through events, requests and
              outcomes, without reaching into their databases.
            </p>
            <div className="flow-foundation">
              <span>Shared identity</span>
              <span>Explicit permissions</span>
              <span>App-owned data</span>
            </div>
          </div>
          <figure>
            <EcosystemDiagram />
            <figcaption>Conceptual OS architecture. Apps participate through declared events.</figcaption>
          </figure>
        </section>
        <section id="architecture" className="flow-section flow-arch">
          <figure>
            <ArchitectureDiagram />
            <figcaption>Illustrative: postgres selected, with everything that depends on it outlined.</figcaption>
          </figure>
          <div>
            <p className="flow-eyebrow">SEE THE WHOLE SYSTEM</p>
            <h2>
              Paste a repository.
              <br />
              See how it fits together.
            </h2>
            <p>
              Give Flow a GitHub or GitLab repository, public or private. It reads the deployment and package files and
              draws the system: which services exist, what they depend on, and what is affected when one of them stops.
            </p>
            <p>
              Then go deeper: package links, folder structure and languages, startup order and request paths as sequence
              diagrams. With AI switched on, Flow can also sketch the behaviour flows it infers.
            </p>
            <div className="flow-foundation">
              <span>System dependencies</span>
              <span>Structure</span>
              <span>Startup order</span>
              <span>Request paths</span>
              <span>AI behaviour, optional</span>
            </div>
          </div>
        </section>
        <section className="flow-section">
          <div className="flow-section-heading">
            <p className="flow-eyebrow">FROM DEFINITION TO DONE</p>
            <h2>
              Build the process.
              <br />
              Understand the outcome.
            </h2>
          </div>
          <div className="flow-features">
            {[
              [
                "Design with clarity",
                "Arrange steps in the visual workflow builder. Configure inputs, validate your draft and publish a version when it is ready.",
                "Visual workflow builder",
              ],
              [
                "Keep decisions human",
                "Approval steps give people a place to review and decide. A workflow can wait for a decision instead of silently moving ahead.",
                "Review & approval",
              ],
              [
                "See where work stands",
                "Follow runs and individual steps. Find what is waiting, inspect failures, and retry or cancel runs when your permissions allow it.",
                "Run visibility",
              ],
              [
                "Start from an issue",
                "Paste a GitHub or GitLab issue and the AI drafts a workflow for you to review. Nothing is published, activated or run until you decide.",
                "AI workflow drafts",
              ],
              [
                "Map a repository",
                "Turn a repository into an interactive architecture: highlight what depends on a component, inspect it, and follow requests through the system.",
                "Architecture diagrams",
              ],
              [
                "Control the connections",
                "Manage credentials and configured destinations with the appropriate role. Pause workflows when you need to stop new work.",
                "Operational controls",
              ],
            ].map(([title, body, label]) => (
              <article key={title}>
                <p className="flow-feature-label">{label}</p>
                <h3>{title}</h3>
                <p>{body}</p>
              </article>
            ))}
          </div>
        </section>
        <section id="questions" className="flow-section flow-faq">
          <div>
            <p className="flow-eyebrow">A FEW THINGS TO KNOW</p>
            <h2>
              Before you
              <br />
              go with the Flow.
            </h2>
          </div>
          <div>
            {[
              [
                "Is Flow another place to do all my work?",
                "Flow coordinates the process. Your apps still do their own work: Docs manages the note and creates the GitHub issue, while Flow tracks the steps and brings approvals together.",
              ],
              [
                "Does signing in give me access to everything?",
                "No. Sign in with your ASafariM account; an administrator assigns your Flow role. What you can view, approve, build or manage depends on your permissions.",
              ],
              [
                "What happens when a step cannot finish?",
                "Flow keeps the run and step status visible, including failures and timeouts. People with the appropriate permission can inspect the run and choose whether to retry or cancel it.",
              ],
              [
                "Does Flow read my code to draw the architecture?",
                "No. It reads only deployment and package files at the commit you choose, through the same guarded connection Flow uses for everything else. A private repository needs a token you add as a Flow credential. The diagrams show how things are wired, not what the code does inside.",
              ],
              [
                "Can every OS app be connected automatically?",
                "An app needs to expose the events and request handlers a workflow uses. The diagram explains the architecture; it does not mean every installed app already has a Flow integration.",
              ],
            ].map(([q, a]) => (
              <details key={q}>
                <summary>{q}</summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </section>
        <section className="flow-closing">
          <FlowMark />
          <p className="flow-eyebrow">LESS HANDOFF. MORE FOLLOW-THROUGH.</p>
          <h2>Give your work a way forward.</h2>
          <p>Sign in above to open Flow with your ASafariM account.</p>
          <a className="flow-secondary" href="#flow-title">
            Back to sign in
          </a>
        </section>
      </main>
    </div>
  );
}
