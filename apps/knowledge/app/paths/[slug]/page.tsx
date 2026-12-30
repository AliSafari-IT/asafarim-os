/** One learning path: what it leads to, what helps first, how long it takes, and its courses in order. */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { duration, pathAction, PathFacts, PathSteps } from "@/components/Paths";
import { TopBar } from "@/components/TopBar";
import { viewKey } from "@/lib/analytics/classify";
import { recordPageView } from "@/lib/analytics/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getDashboard, publishedCatalog } from "@/lib/learning";
import { listPaths } from "@/lib/paths";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ slug: string }> };

async function load(slug: string) {
  const pool = await db();
  const catalog = await publishedCatalog(pool);
  const path = (await listPaths(pool, catalog)).find((p) => p.slug === slug);
  return path ? { pool, catalog, path } : null;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const found = await load((await params).slug);
  return found ? { title: found.path.title, description: found.path.outcome } : {};
}

export default async function PathPage({ params }: Props) {
  const { slug } = await params;
  const found = await load(slug);
  if (!found) notFound();
  const { path } = found;
  await recordPageView(viewKey.path(slug));
  const subject = (await auth())?.user?.id;
  const mine = subject ? (await getDashboard(found.pool, subject, found.catalog)).courses : [];
  const action = pathAction(path, mine);
  return (
    <>
      <TopBar next={`/paths/${slug}`} />
      <main data-testid="path">
        <p className="back-link">
          <Link href="/courses">← Courses and paths</Link>
        </p>
        <p className="eyebrow">{path.kind === "project" ? "Project path" : "Learning path"}</p>
        <h1>{path.title}</h1>
        <p className="lead">{path.outcome}</p>
        <PathFacts path={path} />
        <p>
          <strong>Before you start:</strong> {path.prerequisites || "nothing. This path starts from the beginning."}
        </p>
        <p>
          <Link className="button-link button-large" href={action.href}>
            {action.label} <span aria-hidden="true">→</span>
          </Link>
        </p>
        <h2>{path.courses.length === 1 ? "The course" : `${path.courses.length} courses, in this order`}</h2>
        <PathSteps path={path} mine={mine} />
        <p className="muted">
          About {duration(path.minutes)} of reading, estimated from the lessons&apos; text. Exercises take extra time.
        </p>
      </main>
    </>
  );
}
