/**
 * The home page. A guest gets one path to start on, drawn as a thread of its real lessons, then projects, other courses
 * and a few articles to look something up in. A signed-in learner gets their next lesson, the week's goal and cards, their courses and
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
import { LessonThread } from "@/components/LessonThread";
import { ListRow } from "@/components/ListRow";
import { TopBar } from "@/components/TopBar";
import { viewKey } from "@/lib/analytics/classify";
import { recordPageView } from "@/lib/analytics/server";
import { auth } from "@/lib/auth";
import { listPublished, type PublishedArticle } from "@/lib/content";
import { db } from "@/lib/db";
import {
  getDashboard,
  lessonHref,
  lessonPlaces,
  publishedCatalog,
  type CatalogCourse,
  type Dashboard,
  type LessonPlace,
} from "@/lib/learning";
import { encouragement } from "@/lib/learning-core";
import { lessonCount } from "@/lib/format";
import { one, type SearchParams } from "@/lib/params";
import { listPaths, type LearningPath } from "@/lib/paths";
import { nextCourses, relatedArticles, type Recommendation } from "@/lib/recommend";
import { firstBoard, type Board } from "@/lib/rankings";
import { signupLinkEnabled } from "@/lib/signup";

export const dynamic = "force-dynamic";

/** How many articles a guest is offered under "Look something up". */
const LOOK_UP = 4;

interface HomeData {
  latest: PublishedArticle[];
  /** For a guest: the newest articles that belong to no course. */
  alone: PublishedArticle[];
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
    const [latest, alone, catalog] = await Promise.all([
      listPublished(pool, { limit: subject ? 4 : 20 }),
      subject ? null : listPublished(pool, { limit: LOOK_UP, standalone: true }),
      publishedCatalog(pool),
    ]);
    const [paths, places] = await Promise.all([
      listPaths(pool, catalog),
      lessonPlaces(
        pool,
        latest.items.map((a) => a.id),
      ),
    ]);
    const suggested = [...new Set([...paths.flatMap((p) => p.courses), ...catalog])];
    if (!subject)
      return {
        latest: latest.items,
        alone: alone?.items ?? [],
        places,
        catalog,
        paths,
        top: await firstBoard(pool, suggested, null),
        mine: null,
      };
    const dashboard = await getDashboard(pool, subject, catalog);
    const recommended = [...nextCourses(paths, dashboard), ...(await relatedArticles(pool, dashboard.completedItems))];
    const own = dashboard.courses.flatMap((c) => catalog.find((x) => x.slug === c.slug) ?? []);
    const top = await firstBoard(pool, [...new Set([...own, ...suggested])], subject);
    return {
      latest: latest.items,
      alone: alone?.items ?? [],
      places,
      catalog,
      paths,
      top,
      mine: { dashboard, recommended },
    };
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
      <main className={data?.mine ? "home landing" : "home landing guest-home"}>
        {data === null ? (
          <div className="notice bad" role="alert" data-testid="unavailable">
            This page can&apos;t be loaded right now. Try again in a moment.
          </div>
        ) : data.mine ? (
          <>
            <LearnerHome {...data} mine={data.mine} />
            <section className="home-section" aria-labelledby="latest-heading">
              <div className="section-head">
                <h2 id="latest-heading">Latest articles</h2>
                <Link href="/library">Browse the library</Link>
              </div>
              {data.latest.length ? (
                <ArticleFeed articles={data.latest} places={data.places} heading="h3" />
              ) : (
                <p className="muted" data-testid="empty">
                  Nothing is published yet.
                </p>
              )}
            </section>
          </>
        ) : (
          <GuestHome {...data} />
        )}
      </main>
    </>
  );
}

/** A few articles to look something up in: those that stand alone first, then at most one lesson of each course. */
function toLookUp({ latest, alone, places }: Pick<HomeData, "latest" | "alone" | "places">): PublishedArticle[] {
  const seen = new Set<string>();
  const lessons = latest.filter((a) => {
    const course = places.get(a.id)?.courseSlug;
    return course && !seen.has(course) && seen.add(course);
  });
  return [...alone, ...lessons].slice(0, LOOK_UP);
}

function GuestHome({ latest, alone, places, catalog, paths, top }: HomeData) {
  const featured = paths.find((p) => p.level === "beginner") ?? paths.find((p) => p.kind === "guided");
  const others = paths.filter((p) => p !== featured);
  const inPaths = new Set(paths.flatMap((p) => p.courses.map((c) => c.id)));
  const courses = catalog.filter((c) => !inPaths.has(c.id)).slice(0, 4);
  const articles = toLookUp({ latest, alone, places });
  const first = featured?.courses[0];
  const lesson = first?.modules[0]?.lessons[0];
  return (
    <>
      <header className="hero" data-testid={featured ? "path-card" : undefined}>
        {featured && first && lesson ? (
          <>
            <h1>
              <Link href={`/paths/${featured.slug}`}>{featured.title}</Link>
            </h1>
            <p className="lead">
              {featured.outcome} {lessonCount(featured.lessons)} in{" "}
              {featured.courses.length === 1 ? "one course" : `${featured.courses.length} courses`}, free to read, no
              account needed.
            </p>
            <LessonThread courses={featured.courses} />
            <Link
              className="button-link button-large"
              href={lessonHref(first.slug, lesson.lessonId)}
              data-testid="path-start"
            >
              Start lesson 1
            </Link>
          </>
        ) : (
          <>
            <h1>Learn to build software and work with AI</h1>
            <p className="lead">Courses, projects and articles, free to read, no account needed.</p>
          </>
        )}
      </header>
      {others.length ? (
        <section className="band" aria-labelledby="projects-heading">
          <h2 id="projects-heading">{featured ? "Already know the basics? Build something" : "Build something"}</h2>
          <ul className="rows">
            {others.map((p) => (
              <ListRow
                key={p.slug}
                href={`/paths/${p.slug}`}
                title={p.title}
                text={p.outcome}
                fact={lessonCount(p.lessons)}
                testId="path-row"
              />
            ))}
          </ul>
        </section>
      ) : null}
      {courses.length ? (
        <section className="home-section" aria-labelledby="courses-heading">
          <h2 id="courses-heading">{paths.length ? "More courses" : "Courses"}</h2>
          <ul className="rows" data-testid="course-choice">
            {courses.map((c) => (
              <ListRow
                key={c.slug}
                href={`/courses/${c.slug}`}
                title={c.title}
                text={c.summary}
                fact={lessonCount(c.lessons)}
              />
            ))}
          </ul>
        </section>
      ) : null}
      <section className="home-section" aria-labelledby="look-up-heading">
        <h2 id="look-up-heading">Look something up</h2>
        {articles.length ? (
          <ul className="rows" data-testid="look-up">
            {articles.map((a) => {
              const place = places.get(a.id);
              return (
                <ListRow
                  key={a.slug}
                  href={`/articles/${a.slug}`}
                  title={a.title}
                  text={a.summary || (place ? `From ${place.courseTitle}, readable on its own.` : null)}
                  fact={`${a.readingMinutes} min read`}
                />
              );
            })}
          </ul>
        ) : (
          <p className="muted" data-testid="empty">
            Nothing is published yet.
          </p>
        )}
        <p className="home-more">
          <Link href="/library">Browse the whole library</Link>
          {catalog.length ? <Link href="/courses">See all courses</Link> : null}
        </p>
      </section>
      {top ? <TopLearners {...top} /> : null}
      <section className="band join-panel" data-testid="join">
        <div>
          <h2>Keep your place on every device</h2>
          <p>
            A free account saves the lessons you complete, brings study cards back when they are due and shows your
            progress. Reading never needs one.
          </p>
        </div>
        <form action={signInAction}>
          <input type="hidden" name="next" value="/" />
          <button type="submit" className="secondary">
            {signupLinkEnabled() ? "Create a free account" : "Sign in"}
          </button>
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
