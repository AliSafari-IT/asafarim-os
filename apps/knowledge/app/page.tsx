/**
 * The home page. A guest is asked what they would like to learn: search, the beginner path, the project paths, courses,
 * then the latest articles. A signed-in learner gets their next lesson, the week's goal and cards, their courses and
 * activity (app/learning has the rest). Everything is read from the database; a section with nothing in it is left out.
 */
import Link from "next/link";
import { redirect } from "next/navigation";
import { signInAction } from "@/app/actions";
import { ArticleFeed } from "@/components/ArticleFeed";
import {
  ActivityChart,
  ContinuePanel,
  CourseCards,
  GoalPanel,
  OverviewTiles,
  Recommendations,
  RevisitList,
} from "@/components/Learning";
import { PathCard } from "@/components/Paths";
import { TopLearners } from "@/components/Ranking";
import { RssLink } from "@/components/RssLink";
import { SearchForm } from "@/components/SearchForm";
import { TopBar } from "@/components/TopBar";
import { viewKey } from "@/lib/analytics/classify";
import { recordPageView } from "@/lib/analytics/server";
import { auth } from "@/lib/auth";
import { listPublished, type PublishedArticle } from "@/lib/content";
import { db } from "@/lib/db";
import {
  getDashboard,
  lessonPlaces,
  publishedCatalog,
  type CatalogCourse,
  type Dashboard,
  type LessonPlace,
} from "@/lib/learning";
import { encouragement } from "@/lib/learning-core";
import { one, type SearchParams } from "@/lib/params";
import { listPaths, type LearningPath } from "@/lib/paths";
import { nextCourses, relatedArticles, type Recommendation } from "@/lib/recommend";
import { firstBoard, type Board } from "@/lib/rankings";
import { signupLinkEnabled } from "@/lib/signup";

export const dynamic = "force-dynamic";

interface HomeData {
  latest: PublishedArticle[];
  places: Map<string, LessonPlace>;
  catalog: CatalogCourse[];
  paths: LearningPath[];
  /** The first ranking somebody takes part in, the learner's own courses first. */
  top: { course: CatalogCourse; board: Board } | null;
  mine: { dashboard: Dashboard; recommended: Recommendation[] } | null;
}

async function load(subject: string | undefined): Promise<HomeData | null> {
  try {
    const pool = await db();
    const [latest, catalog] = await Promise.all([listPublished(pool, { limit: 4 }), publishedCatalog(pool)]);
    const [paths, places] = await Promise.all([
      listPaths(pool, catalog),
      lessonPlaces(
        pool,
        latest.items.map((a) => a.id),
      ),
    ]);
    const suggested = [...new Set([...paths.flatMap((p) => p.courses), ...catalog])];
    if (!subject)
      return { latest: latest.items, places, catalog, paths, top: await firstBoard(pool, suggested, null), mine: null };
    const dashboard = await getDashboard(pool, subject, catalog);
    const recommended = [...nextCourses(paths, dashboard), ...(await relatedArticles(pool, dashboard.completedItems))];
    const own = dashboard.courses.flatMap((c) => catalog.find((x) => x.slug === c.slug) ?? []);
    const top = await firstBoard(pool, [...new Set([...own, ...suggested])], subject);
    return { latest: latest.items, places, catalog, paths, top, mine: { dashboard, recommended } };
  } catch {
    return null;
  }
}

export default async function Home({ searchParams }: { searchParams: Promise<SearchParams> }) {
  // The article list used to page here: an old link to a later page still finds it.
  const after = one((await searchParams).after);
  if (after) redirect(`/library?after=${encodeURIComponent(after)}`);
  await recordPageView(viewKey.home);
  const data = await load((await auth())?.user?.id);
  return (
    <>
      <TopBar />
      <main className="home landing">
        {data === null ? (
          <div className="notice bad" role="alert" data-testid="unavailable">
            This page can&apos;t be loaded right now. Try again in a moment.
          </div>
        ) : (
          <>
            {data.mine ? <LearnerHome {...data} mine={data.mine} /> : <GuestHome {...data} />}
            <section className="home-section" aria-labelledby="latest-heading">
              <div className="section-head">
                <h2 id="latest-heading">Latest articles</h2>
                <Link href="/library">Browse the library →</Link>
              </div>
              {data.latest.length ? (
                <ArticleFeed articles={data.latest} places={data.places} heading="h3" />
              ) : (
                <p className="muted" data-testid="empty">
                  Nothing is published yet.
                </p>
              )}
              <p className="home-actions">
                <RssLink />
              </p>
            </section>
          </>
        )}
      </main>
    </>
  );
}

function GuestHome({ catalog, paths, top }: HomeData) {
  const featured = paths.find((p) => p.level === "beginner") ?? paths.find((p) => p.kind === "guided");
  const others = paths.filter((p) => p !== featured);
  return (
    <>
      <header className="landing-hero">
        <p className="eyebrow">ASafariM Knowledge</p>
        <h1>What would you like to learn?</h1>
        <p className="lead">Guided courses, projects and articles on building software and working with AI.</p>
        <SearchForm label="Search articles" />
      </header>
      {featured ? <PathCard path={featured} featured /> : null}
      {others.length ? (
        <section className="home-section" aria-labelledby="projects-heading">
          <div className="section-head">
            <h2 id="projects-heading">Learn by building</h2>
          </div>
          <div className="path-grid">
            {others.map((p) => (
              <PathCard key={p.slug} path={p} />
            ))}
          </div>
        </section>
      ) : null}
      {catalog.length ? (
        <section className="home-section" aria-labelledby="courses-heading">
          <div className="section-head">
            <h2 id="courses-heading">Courses</h2>
            <Link href="/courses">All courses →</Link>
          </div>
          <CourseChoice courses={catalog} />
        </section>
      ) : null}
      {top ? <TopLearners {...top} /> : null}
      <section className="card join-panel" data-testid="join">
        <div>
          <h2>Keep your place on every device</h2>
          <p className="muted">
            A free account saves the lessons you complete, brings study cards back when they are due and shows your
            progress. Reading never needs one.
          </p>
        </div>
        <form action={signInAction}>
          <input type="hidden" name="next" value="/" />
          <button type="submit">{signupLinkEnabled() ? "Create a free account" : "Sign in"}</button>
        </form>
      </section>
    </>
  );
}

function CourseChoice({ courses }: { courses: CatalogCourse[] }) {
  return (
    <ul className="recommendations" data-testid="course-choice">
      {courses.slice(0, 4).map((c) => (
        <li key={c.slug} className="card">
          <h3>
            <Link href={`/courses/${c.slug}`}>{c.title}</Link>
          </h3>
          {c.summary ? <p className="article-summary">{c.summary}</p> : null}
          <p className="muted">
            {c.lessons} {c.lessons === 1 ? "lesson" : "lessons"}
          </p>
        </li>
      ))}
    </ul>
  );
}

function LearnerHome({ catalog, paths, top, mine }: HomeData & { mine: NonNullable<HomeData["mine"]> }) {
  const { dashboard: d, recommended } = mine;
  const current = d.courses.find((c) => c.next);
  const started = d.courses.length > 0;
  const beginner = paths.find((p) => p.level === "beginner");
  const nextCourse = recommended.find((r) => r.kind === "course") ?? null;
  return (
    <>
      <header className="learner-head">
        <div>
          <h1>{started ? "Welcome back" : "Welcome"}</h1>
          <p className="lead" data-testid="encouragement">
            {encouragement({
              daysSinceStudy: d.daysSinceStudy,
              streak: d.streak,
              next: current ? { courseTitle: current.title, left: current.total - current.completed } : null,
            })}
          </p>
        </div>
        {d.streak > 0 ? (
          <p className="streak" data-testid="streak">
            <span aria-hidden="true">🔥</span> {d.streak}-day streak
          </p>
        ) : null}
      </header>
      {!started && beginner ? (
        <>
          <PathCard path={beginner} featured />
          {d.cardsDue || d.goal ? <GoalPanel d={d} /> : null}
        </>
      ) : (
        <div className="learner-top">
          <ContinuePanel d={d} next={nextCourse} />
          <GoalPanel d={d} />
        </div>
      )}
      {!started && catalog.length ? (
        <section className="home-section" aria-labelledby="choose-heading">
          <div className="section-head">
            <h2 id="choose-heading">Or choose a course</h2>
            <Link href="/courses">All courses →</Link>
          </div>
          <CourseChoice courses={catalog} />
        </section>
      ) : null}
      {started ? (
        <>
          <OverviewTiles d={d} />
          <section className="home-section" aria-labelledby="my-courses-heading">
            <div className="section-head">
              <h2 id="my-courses-heading">My courses</h2>
              <Link href="/learning">My learning →</Link>
            </div>
            <CourseCards courses={d.courses.slice(0, 3)} />
          </section>
          <div className="home-cols">
            <section className="card" aria-labelledby="activity-heading">
              <h2 id="activity-heading">Learning activity</h2>
              <ActivityChart bars={d.week} unit="day" caption="This week" />
            </section>
            {d.revisit.length ? (
              <section className="card" aria-labelledby="revisit-heading">
                <h2 id="revisit-heading">Worth another look</h2>
                <RevisitList items={d.revisit} />
              </section>
            ) : null}
          </div>
          {top ? <TopLearners {...top} /> : null}
          {recommended.length ? (
            <section className="home-section" aria-labelledby="recommended-heading">
              <div className="section-head">
                <h2 id="recommended-heading">Recommended for you</h2>
              </div>
              <Recommendations items={recommended} />
            </section>
          ) : null}
        </>
      ) : null}
    </>
  );
}
