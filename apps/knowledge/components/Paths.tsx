/**
 * Learning paths: what each one leads to, what it takes, and its courses in order, with the learner's own progress when
 * signed in. The first path not finished offers the exact next step.
 */
import Link from "next/link";
import type { MyCourse } from "@/lib/learning";
import type { LearningPath } from "@/lib/paths";

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "45 min", "3 h 20 min": reading time, from the lessons' own text. */
export function duration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} h` : "", m || !h ? `${m} min` : ""].filter(Boolean).join(" ");
}

export function PathFacts({ path }: { path: LearningPath }) {
  return (
    <p className="chips path-facts">
      <span className="chip level">{capitalise(path.level)}</span>
      {path.kind === "project" ? <span className="chip level">Project</span> : null}
      <span className="chip level">
        {path.lessons} {path.lessons === 1 ? "lesson" : "lessons"}
      </span>
      <span className="chip level">{duration(path.minutes)} reading</span>
    </p>
  );
}

/** Where the path's button leads: the first course not completed (at its next lesson), else the path itself. */
export function pathAction(path: LearningPath, mine: readonly MyCourse[]): { href: string; label: string } {
  const bySlug = new Map(mine.map((c) => [c.slug, c]));
  for (const c of path.courses) {
    const m = bySlug.get(c.slug);
    if (m && !m.next) continue;
    if (m?.next) return { href: m.next.href, label: `Continue ${c.title}` };
    return {
      href: `/courses/${c.slug}`,
      label: c === path.courses[0] ? "Start the path" : `Start ${c.title}`,
    };
  }
  return { href: `/paths/${path.slug}`, label: "Path completed: review it" };
}

export function PathSteps({ path, mine }: { path: LearningPath; mine: readonly MyCourse[] }) {
  const bySlug = new Map(mine.map((c) => [c.slug, c]));
  return (
    <ol className="path-steps" data-testid="path-steps">
      {path.courses.map((c, i) => {
        const m = bySlug.get(c.slug);
        const done = m && !m.next;
        return (
          <li key={c.slug} data-state={done ? "done" : m ? "active" : "todo"}>
            <span className="path-step-marker" aria-hidden="true">
              {done ? "✓" : i + 1}
            </span>
            <span className="path-step-text">
              <Link href={`/courses/${c.slug}`}>{c.title}</Link>
              <span className="muted">
                {c.lessons} {c.lessons === 1 ? "lesson" : "lessons"} · {duration(c.minutes)}
                {m ? ` · ${done ? "completed" : `${m.completed} of ${m.total} completed`}` : ""}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function PathCard({
  path,
  mine = [],
  featured = false,
}: {
  path: LearningPath;
  mine?: readonly MyCourse[];
  featured?: boolean;
}) {
  const action = pathAction(path, mine);
  return (
    <article className={featured ? "card path-card featured" : "card path-card"} data-testid="path-card">
      <div className="path-card-text">
        {featured ? <p className="eyebrow">New here? Start with this</p> : null}
        <h3>
          <Link href={`/paths/${path.slug}`}>{path.title}</Link>
        </h3>
        <p>{path.outcome}</p>
        <PathFacts path={path} />
        {path.prerequisites ? <p className="muted">Helpful first: {path.prerequisites}</p> : null}
        <Link
          className={featured ? "button-link button-large" : "button-link"}
          href={action.href}
          data-testid="path-start"
        >
          {action.label} <span aria-hidden="true">→</span>
        </Link>
      </div>
      <PathSteps path={path} mine={mine} />
    </article>
  );
}

export function PathList({ paths, mine }: { paths: LearningPath[]; mine: readonly MyCourse[] }) {
  return (
    <div className="path-grid" data-testid="paths">
      {paths.map((p) => (
        <PathCard key={p.slug} path={p} mine={mine} />
      ))}
    </div>
  );
}
