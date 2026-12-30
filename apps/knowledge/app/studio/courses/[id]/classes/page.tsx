/** A course's classes in the Studio: create one, share its code, approve or remove learners, archive it. */
import Link from "next/link";
import { notFound } from "next/navigation";
import { changeClassAction, createClassAction, decideMemberAction } from "../../../class-actions";
import { LocalTime } from "@/components/LocalTime";
import { LearnerAvatar } from "@/components/Avatar";
import { Notices } from "@/components/Notices";
import { TopBar } from "@/components/TopBar";
import { CLASS_LIMITS, listStudioClasses, type StudioClass } from "@/lib/classes";
import { getStudioCourse } from "@/lib/courses";
import { db } from "@/lib/db";
import { one, type SearchParams } from "@/lib/params";
import { requireStudio } from "@/lib/studio";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> };

const STATUS = { pending: "asks to join", active: "member", removed: "removed" } as const;

function Decide({ member, to, label }: { member: StudioClass["members"][number]; to: string; label: string }) {
  return (
    <form action={decideMemberAction} className="inline">
      <input type="hidden" name="member" value={member.id} />
      <input type="hidden" name="status" value={to} />
      <button
        type="submit"
        className={to === "active" ? undefined : "secondary danger"}
        aria-label={`${label} ${member.username ?? "this learner"}`}
      >
        {label}
      </button>
    </form>
  );
}

export default async function StudioClassesPage({ params, searchParams }: Props) {
  const { id } = await params;
  const sp = await searchParams;
  const g = await requireStudio();
  if (!g.ok)
    return (
      <>
        <TopBar next="/studio/courses" />
        <main>
          <Notices error={g.error} />
        </main>
      </>
    );
  const pool = await db();
  const [course, classes] = await Promise.all([
    getStudioCourse(pool, g.actor, id),
    listStudioClasses(pool, g.actor, id),
  ]);
  if (!course || !classes) notFound();
  return (
    <>
      <TopBar next={`/studio/courses/${course.id}/classes`} />
      <main className="wide">
        <nav className="breadcrumbs" aria-label="Breadcrumb">
          <Link href="/studio/courses">← Courses</Link>
          <span aria-hidden="true"> · </span>
          <Link href={`/studio/courses/${course.id}`}>{course.title}</Link>
        </nav>
        <h1>{course.title}: classes</h1>
        <p className="muted">
          Share a class&apos;s code with your learners. They enter it under My learning, and are in the class once you
          approve them. You see their public username only, never an email address.
        </p>
        <Notices error={one(sp.error)} done={one(sp.done)} />
        <section className="card" aria-labelledby="new-class-heading">
          <h2 id="new-class-heading">New class</h2>
          <form action={createClassAction} className="inline-form" data-testid="new-class">
            <input type="hidden" name="course" value={course.id} />
            <label>
              Name
              <input name="name" maxLength={CLASS_LIMITS.name} required />
            </label>
            <button type="submit">Create class</button>
          </form>
        </section>
        {classes.map((c) => (
          <section key={c.id} className="card" aria-label={c.name} data-testid="studio-class">
            <h2>{c.name}</h2>
            <p>
              Code: <code data-testid="join-code">{c.joinCode}</code> ·{" "}
              <Link href={`/classes/${c.id}`}>See the class ranking</Link>
            </p>
            {c.members.length ? (
              <table className="roster" data-testid="roster">
                <caption className="visually-hidden">Learners of {c.name}</caption>
                <thead>
                  <tr>
                    <th scope="col">Username</th>
                    <th scope="col">Status</th>
                    <th scope="col">Asked</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {c.members.map((m) => (
                    <tr key={m.id}>
                      <th scope="row">
                        {m.username ? (
                          <span className="learner-name">
                            <LearnerAvatar avatar={m.avatar} username={m.username} />
                            <span>{m.username}</span>
                          </span>
                        ) : (
                          <span className="muted">No username now</span>
                        )}
                      </th>
                      <td>{STATUS[m.status]}</td>
                      <td>
                        <LocalTime iso={m.requestedAt} withTime={false} />
                      </td>
                      <td className="actions">
                        {m.status !== "active" ? <Decide member={m} to="active" label="Approve" /> : null}
                        {m.status !== "removed" ? (
                          <Decide member={m} to="removed" label={m.status === "pending" ? "Decline" : "Remove"} />
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="muted">Nobody has asked to join yet.</p>
            )}
            <div className="actions">
              <form action={changeClassAction} className="inline">
                <input type="hidden" name="class" value={c.id} />
                <input type="hidden" name="change" value="new_code" />
                <button type="submit" className="secondary">
                  Make a new code
                </button>
              </form>
              <details className="confirm">
                <summary>Archive this class</summary>
                <form action={changeClassAction}>
                  <input type="hidden" name="class" value={c.id} />
                  <input type="hidden" name="change" value="archive" />
                  <p>Its code stops working and its members can&apos;t open it any more.</p>
                  <button type="submit" className="danger-solid">
                    Archive class
                  </button>
                </form>
              </details>
            </div>
          </section>
        ))}
      </main>
    </>
  );
}
