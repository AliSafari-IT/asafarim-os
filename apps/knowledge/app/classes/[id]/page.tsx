/** One class and its ranking: for its active members and the course's instructors. A 404 to anyone else. */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { signInAction } from "@/app/actions";
import { classBoardAction, leaveClassAction } from "@/app/classes/actions";
import { Notices } from "@/components/Notices";
import { BoardPreview, RankingTable, ScoringNote } from "@/components/Ranking";
import { TopBar } from "@/components/TopBar";
import { auth } from "@/lib/auth";
import { getClass } from "@/lib/classes";
import { isUuid } from "@/lib/content";
import { db } from "@/lib/db";
import { describeAccess } from "@/lib/gate";
import { one, type SearchParams } from "@/lib/params";
import { getUsername } from "@/lib/profile";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Class", robots: { index: false, follow: false } };

type Props = { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> };

export default async function ClassPage({ params, searchParams }: Props) {
  const { id } = await params;
  const sp = await searchParams;
  if (!isUuid(id)) notFound();
  const subject = (await auth())?.user?.id;
  // Whether the class exists is not said here either.
  if (!subject)
    return (
      <>
        <TopBar next={`/classes/${id}`} />
        <main data-testid="class-sign-in">
          <h1>Class</h1>
          <form action={signInAction} className="card">
            <input type="hidden" name="next" value={`/classes/${id}`} />
            <p>Classes are for their members. Sign in to continue.</p>
            <button type="submit">Sign in</button>
          </form>
        </main>
      </>
    );
  const pool = await db();
  const { permissions } = await describeAccess(subject);
  const viewer = { subject, permissions };
  const found = await getClass(pool, viewer, id);
  if (!found) notFound();
  const { board, member, course } = found;
  const [username, preview] = member
    ? await Promise.all([
        getUsername(pool, subject),
        member.onBoard ? null : getClass(pool, viewer, id, { preview: true }),
      ])
    : [null, null];
  return (
    <>
      <TopBar next={`/classes/${id}`} />
      <main className="rankings" data-testid="class">
        <p className="back-link">
          <Link href="/learning#classes">← My learning</Link>
        </p>
        <p className="eyebrow">Class</p>
        <h1>{found.name}</h1>
        <p>
          {course.public ? (
            <Link href={`/courses/${course.slug}`}>{course.title}</Link>
          ) : (
            `${course.title} (not published)`
          )}
        </p>
        <Notices error={one(sp.error)} done={one(sp.done)} />
        <section className="card" aria-labelledby="class-ranking-heading">
          <h2 id="class-ranking-heading">Class ranking</h2>
          {board.participants ? (
            <RankingTable board={board} caption={`Ranking of ${found.name}`} />
          ) : (
            <p data-testid="ranking-empty">Nobody in the class is in the ranking yet.</p>
          )}
          <p className="muted">
            Only members who chose to take part are here. Only the class and its instructors can see it.
          </p>
          <ScoringNote />
        </section>
        {member ? (
          <section className="card" data-testid="class-participation">
            <h2>{member.onBoard ? "You take part" : "Take part"}</h2>
            {username === null ? (
              <p>
                <Link href="/account">Choose a public username</Link> before you join the class ranking.
              </p>
            ) : (
              <>
                {member.onBoard ? (
                  <p>
                    The class sees <strong>{username}</strong> with your rank and best score.
                  </p>
                ) : (
                  <>
                    <p>
                      If you join, the class and its instructors will see exactly this. It doesn&apos;t put you in the
                      course&apos;s public ranking.
                    </p>
                    <BoardPreview
                      row={preview?.board.mine ?? preview?.board.top.find((r) => r.me) ?? null}
                      username={username}
                    />
                  </>
                )}
                <form action={classBoardAction}>
                  <input type="hidden" name="class" value={id} />
                  <input type="hidden" name="on" value={member.onBoard ? "0" : "1"} />
                  <button
                    type="submit"
                    className={member.onBoard ? "secondary" : undefined}
                    data-testid={member.onBoard ? "leave" : "join"}
                  >
                    {member.onBoard ? "Leave the class ranking" : "Join the class ranking"}
                  </button>
                </form>
              </>
            )}
            <form action={leaveClassAction}>
              <input type="hidden" name="class" value={id} />
              <button type="submit" className="secondary danger" data-testid="leave-class">
                Leave the class
              </button>
            </form>
          </section>
        ) : null}
        {found.instructor ? (
          <p>
            <Link href={`/studio/courses/${course.id}/classes`}>Manage this class in the Studio</Link>
          </p>
        ) : null}
      </main>
    </>
  );
}
