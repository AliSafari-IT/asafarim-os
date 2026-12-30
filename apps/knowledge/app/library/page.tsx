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
import { lessonPlaces, publishedCatalog } from "@/lib/learning";
import { one, type SearchParams } from "@/lib/params";
import { listTopics } from "@/lib/taxonomy";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Library",
  description: "Every article on ASafariM Knowledge, newest first.",
};

export default async function LibraryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const after = one((await searchParams).after);
  const pool = await db();
  const [page, catalog, topics] = await Promise.all([
    listPublished(pool, { after }),
    publishedCatalog(pool),
    listTopics(pool),
  ]);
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
            {topics
              .filter((t) => !t.parentId)
              .map((t) => (
                <Link key={t.id} className="chip" href={`/topics/${t.slug}`}>
                  {t.name}
                </Link>
              ))}
            <RssLink />
          </p>
        </header>
        {page.items.length === 0 ? (
          <p className="muted" data-testid="empty">
            Nothing is published yet.
          </p>
        ) : (
          <ArticleFeed articles={page.items} places={lessonPlaces(catalog)} featureFirst={!after} />
        )}
        <Pager after={after} next={page.next} base="/library" label="Older articles" />
      </main>
    </>
  );
}
