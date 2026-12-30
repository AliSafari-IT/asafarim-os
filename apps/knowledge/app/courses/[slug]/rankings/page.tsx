/**
 * A course's ranking: who took part by choice, the score that counts, and, for a signed-in learner, exactly what others
 * would see before they join. A course without an open assessment has no such page.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { signInAction } from "@/app/actions";
import { joinRankingAction, leaveRankingAction } from "@/app/account/profile-actions";
import { CourseTabs } from "@/components/CourseTabs";
import { Notices } from "@/components/Notices";
import { RankingTable, ScoringNote } from "@/components/Ranking";
import { TopBar } from "@/components/TopBar";
import { UsernameForm } from "@/components/UsernameForm";
import { viewKey } from "@/lib/analytics/classify";
import { recordPageView } from "@/lib/analytics/server";
import { assessmentTeaser } from "@/lib/assessments";
import { auth } from "@/lib/auth";
import { getPublishedCourse } from "@/lib/courses";
import { db } from "@/lib/db";
import { one, type SearchParams } from "@/lib/params";
import { getUsername } from "@/lib/profile";
import { getBoard, isJoined, myScore } from "@/lib/rankings";
import { isSlug } from "@/lib/validation";

export const dynamic = "force-dynamic";
// Names people chose for this page, not for search engines.
export const metadata: Metadata = { title: "Rankings", robots: { index: false } };

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<SearchParams> };

export default async function RankingsPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const sp = await searchParams;
  if (!isSlug(slug)) notFound();
  const pool = await db();
  const [course, assessment] = await Promise.all([getPublishedCourse(pool, slug), assessmentTeaser(pool, slug)]);
  if (!course || !assessment) notFound();
  await recordPageView(viewKey.rankings(slug));
  const subject = (await auth())?.user?.id ?? null;
  const board = await getBoard(pool, course.id, subject);
  return (
    <>
      <TopBar next={`/courses/${slug}/rankings`} />
      <main className="rankings">
        <p className="back-link">
          <Link href="/courses">← All courses</Link>
        </p>
        <h1>{course.title}</h1>
        <CourseTabs slug={slug} current="rankings" />
        <Notices error={one(sp.error)} done={one(sp.done)} />
        <section className="card" aria-labelledby="ranking-heading">
          <h2 id="ranking-heading">Top learners</h2>
          {board.participants ? (
            <>
              <RankingTable board={board} caption={`Top learners in ${course.title}`} />
              <p className="muted" data-testid="participants">
                {board.participants} {board.participants === 1 ? "learner takes" : "learners take"} part.
              </p>
            </>
          ) : (
            <p data-testid="ranking-empty">
              Nobody is in this ranking yet. Take the assessment and join, and yours is the first name here.
            </p>
          )}
          <ScoringNote />
        </section>
        <Participation slug={slug} courseId={course.id} subject={subject} />
      </main>
    </>
  );
}

async function Participation({ slug, courseId, subject }: { slug: string; courseId: string; subject: string | null }) {
  if (!subject)
    return (
      <section className="card" data-testid="ranking-guest">
        <h2>Take part</h2>
        <p>Rankings are optional. Sign in to choose a public username and join.</p>
        <form action={signInAction}>
          <input type="hidden" name="next" value={`/courses/${slug}/rankings`} />
          <button type="submit" className="secondary">
            Sign in
          </button>
        </form>
      </section>
    );
  const pool = await db();
  const [username, joined, score] = await Promise.all([
    getUsername(pool, subject),
    isJoined(pool, courseId, subject),
    myScore(pool, courseId, subject),
  ]);
  if (!username)
    return (
      <section className="card" data-testid="ranking-username">
        <h2>Take part</h2>
        <p>
          Rankings are optional, and you are in none. To join this one, first choose the name others will see. Saving a
          username doesn&apos;t join anything yet.
        </p>
        <UsernameForm username={null} back={`/courses/${slug}/rankings`} />
      </section>
    );
  const preview = await getBoard(pool, courseId, subject, { preview: true });
  const row = preview.mine ?? preview.top.find((r) => r.me);
  const takeIt = (
    <p>
      You don&apos;t have a score that counts yet.{" "}
      <Link href={`/courses/${slug}/assessment`}>Go to the assessment</Link>.
    </p>
  );
  return (
    <section className="card" data-testid="ranking-participation">
      <h2>{joined ? "You take part" : "Take part"}</h2>
      {joined ? (
        <>
          <p>
            Others see <strong>{username}</strong>
            {score === null ? " once you have a score that counts." : ` with your best score, ${score}%.`}
          </p>
          {score === null ? takeIt : null}
        </>
      ) : (
        <>
          <p>If you join, everyone, signed in or not, will see exactly this, and it will follow your best score:</p>
          {row ? (
            <dl className="ranking-preview" data-testid="ranking-preview">
              <div>
                <dt>Rank</dt>
                <dd>{row.rank}</dd>
              </div>
              <div>
                <dt>Learner</dt>
                <dd>{row.username}</dd>
              </div>
              <div>
                <dt>Best score</dt>
                <dd>{row.score}%</dd>
              </div>
            </dl>
          ) : (
            <>
              <p data-testid="ranking-preview">
                <strong>{username}</strong>, with your rank and best score once you have one.
              </p>
              {takeIt}
            </>
          )}
        </>
      )}
      <form action={joined ? leaveRankingAction : joinRankingAction}>
        <input type="hidden" name="slug" value={slug} />
        <button type="submit" className={joined ? "secondary" : undefined} data-testid={joined ? "leave" : "join"}>
          {joined ? "Leave this ranking" : "Join this ranking"}
        </button>
      </form>
      <p className="muted">
        You can leave at any time, and are gone from it at once. Change or remove your username in{" "}
        <Link href="/account">your account</Link>.
      </p>
    </section>
  );
}
