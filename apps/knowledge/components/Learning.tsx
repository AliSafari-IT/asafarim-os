/**
 * The pieces of a learner's home page and My learning: the one next step, the weekly goal, courses, activity and
 * milestones. Everything comes from lib/learning.ts for the signed-in account; a piece with nothing to say isn't drawn.
 */
import Link from "next/link";
import { LocalTime } from "@/components/LocalTime";
import { addDays, type Achievement, type Bar } from "@/lib/learning-core";
import type { Dashboard, MyCourse, MyScore, Revisit } from "@/lib/learning";
import type { Recommendation } from "@/lib/recommend";

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function Meter({ value, max, label }: { value: number; max: number; label: string }) {
  return (
    <span
      className="progress-track"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.min(value, max)}
    >
      <span
        className="progress-fill"
        style={{ width: `${max ? Math.min(100, Math.round((value / max) * 100)) : 0}%` }}
      />
    </span>
  );
}

/** The large panel: the exact next lesson; or, with every started course finished, what to do now. */
export function ContinuePanel({ d, next }: { d: Dashboard; next: Recommendation | null }) {
  const course = d.courses.find((c) => c.next);
  if (course?.next)
    return (
      <section className="card continue-panel" aria-labelledby="continue-heading" data-testid="continue">
        <p className="eyebrow">Continue learning</p>
        <h2 id="continue-heading">{course.next.title}</h2>
        {course.next.summary ? <p className="lead">{course.next.summary}</p> : null}
        <p className="muted">
          Lesson {course.next.number} of {course.total} in <Link href={`/courses/${course.slug}`}>{course.title}</Link>
        </p>
        <div className="continue-progress">
          <Meter value={course.completed} max={course.total} label={`${course.title}: lessons completed`} />
          <span className="progress-text">
            {course.completed} of {course.total} completed
          </span>
        </div>
        <Link className="button-link button-large" href={course.next.href} data-testid="continue-link">
          Continue learning <span aria-hidden="true">→</span>
        </Link>
      </section>
    );
  const test = d.readyToAssess[0];
  const last = d.courses[0];
  return (
    <section className="card continue-panel" aria-labelledby="continue-heading" data-testid="continue">
      <p className="eyebrow">{last ? "Course completed" : "Your first course"}</p>
      <h2 id="continue-heading">
        {test ? `Test what you learned in ${test.title}` : next ? next.title : last ? last.title : "Choose a course"}
      </h2>
      <p className="lead">
        {test
          ? "You have completed every lesson. The assessment shows which ones are worth another look."
          : next
            ? next.summary
            : last
              ? "You have completed every lesson of the courses you started."
              : "Pick what you would like to learn. Your place is kept on every device."}
      </p>
      <div className="row-buttons">
        {test ? (
          <Link
            className="button-link button-large"
            href={`/courses/${test.slug}/assessment`}
            data-testid="continue-link"
          >
            Take the assessment <span aria-hidden="true">→</span>
          </Link>
        ) : next ? (
          <Link className="button-link button-large" href={next.href} data-testid="continue-link">
            {last ? "See the next course" : "See the course"} <span aria-hidden="true">→</span>
          </Link>
        ) : (
          <Link className="button-link button-large" href="/courses" data-testid="continue-link">
            Browse courses <span aria-hidden="true">→</span>
          </Link>
        )}
        {last ? (
          <Link className="button-link secondary-link" href={`/courses/${last.slug}`}>
            Review {last.title}
          </Link>
        ) : null}
      </div>
    </section>
  );
}

export function GoalPanel({ d }: { d: Dashboard }) {
  const done = d.week.reduce((sum, b) => sum + b.count, 0);
  const due = d.courses.filter((c) => c.cardsDue > 0).sort((a, b) => b.cardsDue - a.cardsDue)[0];
  const share = d.goal ? Math.min(1, done / d.goal) : 0;
  const r = 40;
  const length = 2 * Math.PI * r;
  return (
    <section className="card goal-panel" aria-labelledby="goal-heading" data-testid="goal">
      <h2 id="goal-heading">This week</h2>
      {d.goal ? (
        <div className="goal-ring-row">
          <svg viewBox="0 0 96 96" className="goal-ring" aria-hidden="true">
            <circle cx="48" cy="48" r={r} className="ring-track" />
            <circle
              cx="48"
              cy="48"
              r={r}
              className="ring-fill"
              strokeDasharray={`${share * length} ${length}`}
              transform="rotate(-90 48 48)"
            />
            <text x="48" y="55" textAnchor="middle" className="goal-ring-text">
              {Math.round(share * 100)}%
            </text>
          </svg>
          <p data-testid="goal-text">
            <strong>
              {done} of {n(d.goal, "lesson")}
            </strong>
            <br />
            <span className="muted">{done >= d.goal ? "Goal reached. Well done!" : `${d.goal - done} to go`}</span>
          </p>
        </div>
      ) : (
        <p data-testid="goal-text">
          <strong>{n(done, "lesson")}</strong> completed. <Link href="/learning#goal">Set a weekly goal</Link>
        </p>
      )}
      <p className="goal-cards" data-testid="cards-due">
        {d.cardsDue ? (
          <>
            <strong>{n(d.cardsDue, "card")}</strong> to review today
          </>
        ) : (
          <span className="muted">No study cards due today.</span>
        )}
      </p>
      {due ? (
        <Link
          className="button-link secondary-link"
          href={`/courses/${due.slug}/cards?due=1`}
          data-testid="review-cards"
        >
          Review {due.title}
        </Link>
      ) : null}
    </section>
  );
}

export function OverviewTiles({ d }: { d: Dashboard }) {
  const best = d.scores.length ? Math.max(...d.scores.map((s) => s.best)) : null;
  const tiles = [
    { label: d.courses.length === 1 ? "course" : "courses", value: String(d.courses.length) },
    { label: d.lessonsCompleted === 1 ? "lesson completed" : "lessons completed", value: String(d.lessonsCompleted) },
    ...(best === null ? [] : [{ label: "best score", value: `${best}%` }]),
    { label: "milestones", value: String(d.achievements.filter((a) => a.earned).length) },
  ];
  return (
    <ul className="overview-tiles" aria-label="Your learning overview" data-testid="overview">
      {tiles.map((t) => (
        <li key={t.label} className="card">
          <span className="stat-value">{t.value}</span>
          <span className="stat-label">{t.label}</span>
        </li>
      ))}
    </ul>
  );
}

export function CourseCards({ courses }: { courses: MyCourse[] }) {
  return (
    <ul className="my-courses" data-testid="my-courses">
      {courses.map((c) => (
        <li key={c.slug} className="card">
          <h3>
            <Link href={`/courses/${c.slug}`}>{c.title}</Link>
          </h3>
          <Meter value={c.completed} max={c.total} label={`${c.title}: lessons completed`} />
          <p className="progress-text">
            {c.completed} of {c.total} lessons completed
          </p>
          {c.next ? (
            <Link href={c.next.href}>
              Continue with lesson {c.next.number} <span aria-hidden="true">→</span>
            </Link>
          ) : (
            <span className="course-done">
              <span aria-hidden="true">✓</span> Completed
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });
const DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const at = (day: string) => new Date(`${day}T00:00:00Z`);

/** Lessons completed per day or week as thin columns: one measure, one colour, each count above its column. */
export function ActivityChart({ bars, unit, caption }: { bars: Bar[]; unit: "day" | "week"; caption: string }) {
  const max = Math.max(1, ...bars.map((b) => b.count));
  const total = bars.reduce((sum, b) => sum + b.count, 0);
  const name = (b: Bar) =>
    unit === "day"
      ? `${DAY.format(at(b.from))} ${DATE.format(at(b.from))}`
      : `${DATE.format(at(b.from))} to ${DATE.format(at(addDays(b.from, 6)))}`;
  return (
    <figure className="activity" data-testid={`activity-${unit}`}>
      <figcaption>
        {caption}: <strong>{n(total, "lesson")}</strong>
      </figcaption>
      <div className="activity-bars" aria-hidden="true">
        {bars.map((b) => (
          <div key={b.from} className="activity-col" title={`${name(b)}: ${n(b.count, "lesson")}`}>
            <span className="activity-value">{b.count || ""}</span>
            <span className="activity-bar" style={{ height: `${Math.round((b.count / max) * 88)}px` }} />
            <span className="activity-label">{unit === "day" ? DAY.format(at(b.from)) : DATE.format(at(b.from))}</span>
          </div>
        ))}
      </div>
      <details className="chart-numbers">
        <summary>Show the numbers</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{unit === "day" ? "Day" : "Week"}</th>
              <th scope="col">Lessons completed</th>
            </tr>
          </thead>
          <tbody>
            {bars.map((b) => (
              <tr key={b.from}>
                <th scope="row">{name(b)}</th>
                <td>{b.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

export function RevisitList({ items }: { items: Revisit[] }) {
  return (
    <ul className="plain-list" data-testid="revisit">
      {items.map((r) => (
        <li key={`${r.courseSlug}:${r.area.key}`}>
          <Link href={`/courses/${r.courseSlug}/lessons/${r.area.lessonId}`}>{r.area.title}</Link>
          <span className="muted">
            {r.area.mastery}% right in your {r.courseTitle} assessment
          </span>
        </li>
      ))}
    </ul>
  );
}

export function Recommendations({ items }: { items: Recommendation[] }) {
  return (
    <ul className="recommendations" data-testid="recommendations">
      {items.map((r) => (
        <li key={r.href} className="card">
          <p className="eyebrow">{r.kind === "course" ? "Course" : "Article"}</p>
          <h3>
            <Link href={r.href}>{r.title}</Link>
          </h3>
          {r.summary ? <p className="article-summary">{r.summary}</p> : null}
          <p className="muted">{r.why}</p>
        </li>
      ))}
    </ul>
  );
}

export function AchievementList({ items }: { items: Achievement[] }) {
  return (
    <ul className="achievements" data-testid="achievements">
      {items.map((a) => (
        <li key={a.key} className={a.earned ? "card earned" : "card"} data-testid={`achievement-${a.key}`}>
          <span className="achievement-icon" aria-hidden="true">
            {a.icon}
          </span>
          <span>
            <strong>{a.name}</strong>
            <span className="muted">{a.how}</span>
            <span className="achievement-state">
              {a.earned ? "✓ Earned" : `Not yet${a.progress ? ` · ${a.progress}` : ""}`}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ScoreList({ scores }: { scores: MyScore[] }) {
  return (
    <ul className="plain-list" data-testid="my-scores">
      {scores.map((s) => (
        <li key={s.slug}>
          <Link href={`/courses/${s.slug}/assessment`}>{s.title}</Link>
          <span>
            Best <strong>{s.best}%</strong> · {s.scores.map((x) => `${x.score}%`).join(" → ")}
          </span>
          {s.change ? <span className="muted">{s.change}</span> : null}
          <span className="muted">
            {s.nextAttemptAt ? (
              <>
                Next attempt from <LocalTime iso={s.nextAttemptAt} />
              </>
            ) : s.passed ? (
              "Passed."
            ) : (
              "You can take it again now."
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}
