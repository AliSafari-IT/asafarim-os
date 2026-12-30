/**
 * My learning: the signed-in learner's own courses, goal, activity, scores and milestones. Private: only their rows are
 * read (lib/learning.ts), and a guest is asked to sign in.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { signInAction } from "@/app/actions";
import { setGoalAction } from "@/app/learning/actions";
import {
  AchievementList,
  ActivityChart,
  ContinuePanel,
  CourseCards,
  GoalPanel,
  RevisitList,
  ScoreList,
} from "@/components/Learning";
import { Notices } from "@/components/Notices";
import { TopBar } from "@/components/TopBar";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getDashboard, publishedCatalog } from "@/lib/learning";
import { GOAL } from "@/lib/learning-core";
import { one, type SearchParams } from "@/lib/params";
import { listPaths } from "@/lib/paths";
import { nextCourses } from "@/lib/recommend";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "My learning", robots: { index: false } };

export default async function LearningPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const subject = (await auth())?.user?.id;
  if (!subject)
    return (
      <>
        <TopBar next="/learning" />
        <main>
          <h1>My learning</h1>
          <div className="card" data-testid="learning-sign-in">
            <p>Sign in to see your courses, keep your place on every device and set a weekly goal.</p>
            <form action={signInAction}>
              <input type="hidden" name="next" value="/learning" />
              <button type="submit">Sign in</button>
            </form>
            <p className="muted">
              Just looking? <Link href="/courses">Browse the courses</Link>, no account needed.
            </p>
          </div>
        </main>
      </>
    );
  const pool = await db();
  const catalog = await publishedCatalog(pool);
  const [d, paths] = await Promise.all([getDashboard(pool, subject, catalog), listPaths(pool, catalog)]);
  return (
    <>
      <TopBar next="/learning" />
      <main className="home landing" data-testid="learning">
        <div className="page-head">
          <h1>My learning</h1>
          <Link className="button-link secondary-link" href="/assessments">
            Assessments
          </Link>
        </div>
        <p className="muted">
          Only you can see this page. Your public username and rankings are in <Link href="/account">your account</Link>
          .
        </p>
        <Notices error={one(sp.error)} done={one(sp.done)} />
        <div className="learner-top">
          <ContinuePanel d={d} next={nextCourses(paths, d)[0] ?? null} />
          <GoalPanel d={d} />
        </div>

        {d.courses.length ? (
          <section className="home-section" aria-labelledby="courses-heading">
            <h2 id="courses-heading">Courses</h2>
            <CourseCards courses={d.courses} />
          </section>
        ) : null}

        <div className="home-cols">
          <section className="card" aria-labelledby="activity-heading">
            <h2 id="activity-heading">Activity</h2>
            <ActivityChart bars={d.weeks} unit="week" caption="The last eight weeks" />
          </section>
          <section className="card" id="goal" aria-labelledby="goal-form-heading">
            <h2 id="goal-form-heading">Weekly goal</h2>
            <p className="muted">How many lessons would you like to complete in a week? Only you see it.</p>
            <form action={setGoalAction} className="inline-form" data-testid="goal-form">
              <label>
                Lessons a week
                <input
                  type="number"
                  name="goal"
                  min={GOAL.min}
                  max={GOAL.max}
                  defaultValue={d.goal ?? ""}
                  placeholder={`For example ${GOAL.suggested}`}
                />
              </label>
              <button type="submit">Save goal</button>
            </form>
            <p className="muted">Leave it empty for no goal.</p>
          </section>
        </div>

        {d.scores.length ? (
          <div className="home-cols">
            <section className="card" aria-labelledby="scores-heading">
              <h2 id="scores-heading">Assessments</h2>
              <ScoreList scores={d.scores} />
            </section>
            {d.revisit.length ? (
              <section className="card" aria-labelledby="revisit-heading">
                <h2 id="revisit-heading">Worth another look</h2>
                <RevisitList items={d.revisit} />
              </section>
            ) : null}
          </div>
        ) : null}

        <section className="home-section" aria-labelledby="milestones-heading">
          <h2 id="milestones-heading">Milestones</h2>
          <AchievementList items={d.achievements} />
        </section>
      </main>
    </>
  );
}
