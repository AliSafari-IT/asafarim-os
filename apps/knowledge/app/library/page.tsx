/** The library: every published article, newest first, a page at a time. Open to anyone; published revisions only. */
import type { Metadata } from "next";
import Link from "next/link";
import { ArticleFeed } from "@/components/ArticleFeed";
import { Pager } from "@/components/Pager";
import { RssLink } from "@/components/RssLink";
import { SearchForm } from "@/components/SearchForm";
import { TopBar } from "@/components/TopBar";
import { viewKey } from "@/lib/analytics/classify";
import { recordPageView } from "@/lib/analytics/server";
import { listPublished } from "@/lib/content";
import { db } from "@/lib/db";
import { lessonPlaces } from "@/lib/learning";
import { one, type SearchParams } from "@/lib/params";
import { listTopics } from "@/lib/taxonomy";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Library",
  description: "Every article on ASafariM Knowledge, newest first.",
};

async function load(after: string | undefined) {
  try {
    const pool = await db();
    const [page, topics] = await Promise.all([listPublished(pool, { after }), listTopics(pool)]);
    const places = await lessonPlaces(
      pool,
      page.items.map((a) => a.id),
    );
    return { page, topics, places };
  } catch {
    return null;
  }
}

export default async function LibraryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const after = one((await searchParams).after);
  const data = await load(after);
  await recordPageView(viewKey.library);
  return (
    <>
      <TopBar next="/library" />
      <main className="home library">
        <header className="home-hero">
          <p className="eyebrow">Library</p>
          <h1>Articles</h1>
          <p className="lead">Everything published here, newest first.</p>
          <SearchForm label="Search the library" />
          <p className="home-actions chips">
            {(data?.topics ?? [])
              .filter((t) => !t.parentId)
              .map((t) => (
                <Link key={t.id} className="chip" href={`/topics/${t.slug}`}>
                  {t.name}
                </Link>
              ))}
            <RssLink />
          </p>
        </header>
        {data === null ? (
          <div className="notice bad" role="alert" data-testid="unavailable">
            Articles can&apos;t be loaded right now. Try again in a moment.
          </div>
        ) : data.page.items.length === 0 ? (
          <p className="muted" data-testid="empty">
            Nothing is published yet.
          </p>
        ) : (
          <ArticleFeed articles={data.page.items} places={data.places} featureFirst={!after} />
        )}
        <Pager after={after} next={data?.page.next ?? null} base="/library" label="Older articles" />
      </main>
    </>
  );
}
