/** The Studio's learning paths: create, edit, order, publish and delete. For whoever manages every course. */
import { forbidden } from "next/navigation";
import { Notices } from "@/components/Notices";
import { StudioTabs } from "@/components/StudioTabs";
import { TopBar } from "@/components/TopBar";
import { deletePathAction, savePathAction } from "@/app/studio/path-actions";
import { listStudioCourses } from "@/lib/courses";
import { db } from "@/lib/db";
import { one, type SearchParams } from "@/lib/params";
import { listStudioPaths, PATH_KINDS, PATH_LEVELS, PATH_LIMITS, type StudioPath } from "@/lib/paths";
import { seesAllCourses } from "@/lib/policy";
import { requireStudio } from "@/lib/studio";

export const dynamic = "force-dynamic";

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function PathForm({
  path,
  courses,
}: {
  path: StudioPath | null;
  courses: { id: string; title: string; status: string }[];
}) {
  return (
    <form action={savePathAction} data-testid={path ? "edit-path" : "new-path"}>
      {path ? <input type="hidden" name="id" value={path.id} /> : null}
      <label>
        Title
        <input name="title" maxLength={PATH_LIMITS.title} defaultValue={path?.title} required />
      </label>
      <label>
        Address <span className="muted">(empty: made from the title)</span>
        <input name="slug" maxLength={96} pattern="[a-z0-9]+(-[a-z0-9]+)*" defaultValue={path?.slug} />
      </label>
      <label>
        Outcome <span className="muted">(what a learner can do afterwards)</span>
        <textarea name="outcome" rows={2} maxLength={PATH_LIMITS.outcome} defaultValue={path?.outcome} required />
      </label>
      <label>
        Prerequisites <span className="muted">(empty: none)</span>
        <input name="prerequisites" maxLength={PATH_LIMITS.prerequisites} defaultValue={path?.prerequisites} />
      </label>
      <div className="facets">
        <label>
          Level
          <select name="level" defaultValue={path?.level ?? "beginner"}>
            {PATH_LEVELS.map((l) => (
              <option key={l} value={l}>
                {capitalise(l)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Kind
          <select name="kind" defaultValue={path?.kind ?? "guided"}>
            {PATH_KINDS.map((k) => (
              <option key={k} value={k}>
                {capitalise(k)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Order
          <input type="number" name="position" min={0} max={1000} defaultValue={path?.position ?? 0} />
        </label>
      </div>
      <fieldset className="path-courses">
        <legend>Courses, in order</legend>
        {Array.from({ length: PATH_LIMITS.courses }, (_, i) => (
          <label key={i}>
            <span className="visually-hidden">Course {i + 1}</span>
            <select name="course" defaultValue={path?.courseIds[i] ?? ""}>
              <option value="">{i + 1}. None</option>
              {courses.map((c) => (
                <option key={c.id} value={c.id}>
                  {i + 1}. {c.title}
                  {c.status === "published" ? "" : ` (${c.status})`}
                </option>
              ))}
            </select>
          </label>
        ))}
      </fieldset>
      <label className="check">
        <input type="checkbox" name="published" defaultChecked={path?.published} /> Show it to everyone
      </label>
      <button type="submit">{path ? "Save path" : "Create path"}</button>
    </form>
  );
}

export default async function StudioPathsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const g = await requireStudio();
  if (!g.ok)
    return (
      <>
        <TopBar next="/studio/paths" />
        <main>
          <Notices error={g.error} />
        </main>
      </>
    );
  if (!seesAllCourses(g.actor)) forbidden();
  const pool = await db();
  const [paths, courses] = await Promise.all([
    listStudioPaths(pool, g.actor),
    listStudioCourses(pool, g.actor, { limit: 200 }),
  ]);
  return (
    <>
      <TopBar next="/studio/paths" />
      <main className="studio">
        <header className="studio-head">
          <h1>Learning paths</h1>
          <p className="muted">
            Courses in a suggested order. The first beginner path is featured on the home page. Withdrawn courses drop
            out of a path until they are public again.
          </p>
        </header>
        <StudioTabs actor={g.actor} current="paths" />
        <Notices error={one(sp.error)} done={one(sp.done)} />
        {paths.map((p) => (
          <details key={p.id} className="card" data-testid="studio-path">
            <summary>
              <strong>{p.title}</strong>{" "}
              <span className={p.published ? "badge published" : "badge draft"}>
                {p.published ? "published" : "draft"}
              </span>
            </summary>
            <PathForm path={p} courses={courses.items} />
            <details className="confirm">
              <summary>Delete this path</summary>
              <form action={deletePathAction}>
                <input type="hidden" name="id" value={p.id} />
                <p>Its courses and everyone&apos;s progress stay.</p>
                <button type="submit" className="danger-solid">
                  Delete path
                </button>
              </form>
            </details>
          </details>
        ))}
        <section className="card" aria-labelledby="new-path-heading">
          <h2 id="new-path-heading">New path</h2>
          <PathForm path={null} courses={courses.items} />
        </section>
      </main>
    </>
  );
}
