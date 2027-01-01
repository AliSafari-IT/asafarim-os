/**
 * Public search (#357): a query and facet filters (topic, technology, level, language) over published articles
 * only. Rate limited per client like the API; the filters apply before ranking and paging (lib/search.ts).
 */
import { viewKey } from "@/lib/analytics/classify";
import { recordPageView } from "@/lib/analytics/server";
import { one, type SearchParams } from "@/lib/params";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { SearchResults } from "@/components/SearchResults";
import { Pager } from "@/components/Pager";
import { TopBar } from "@/components/TopBar";
import { db } from "@/lib/db";
import { clientKey, searchLimiter } from "@/lib/rate-limit";
import { normaliseFilters, searchPublished, type SearchPage } from "@/lib/search";
import { LANGUAGES, LEVELS, listTags, listTopics, type Tag, type Topic } from "@/lib/taxonomy";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Search" };

type Props = { searchParams: Promise<SearchParams> };

export default async function SearchPage({ searchParams }: Props) {
  const sp = await searchParams;
  const q = (one(sp.q) ?? "").slice(0, 200);
  const filters = normaliseFilters({
    topic: one(sp.topic),
    technology: one(sp.technology),
    level: one(sp.level),
    language: one(sp.language),
  });
  const asked = Boolean(q.trim() || filters.topic || filters.technology || filters.level || filters.language);

  await recordPageView(viewKey.search, q.trim() && !one(sp.after) ? q : undefined);

  let page: SearchPage | null = null;
  let topics: Topic[] = [];
  let technologies: Tag[] = [];
  let error: "unavailable" | "rate_limited" | null = null;
  try {
    const pool = await db();
    [topics, technologies] = await Promise.all([
      listTopics(pool),
      listTags(pool).then((t) => t.filter((x) => x.kind === "technology")),
    ]);
    if (asked) {
      const limited = searchLimiter.take(clientKey(await headers()));
      if (!limited.ok) error = "rate_limited";
      else page = await searchPublished(pool, { q, filters, after: one(sp.after) });
    }
  } catch {
    error = "unavailable";
  }
  const keep = new URLSearchParams(
    Object.entries({ q, ...filters }).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""),
  );
  const base = `/search?${keep}`;

  return (
    <>
      <TopBar next="/search" search={false} />
      <main>
        <h1>Search</h1>
        <form
          action="/search"
          method="get"
          className="filter-form"
          role="search"
          aria-label="Search and filter articles"
          data-testid="search-form"
        >
          <div className="filter-query">
            <label htmlFor="search-q">Words, identifiers or a title</label>
            <input
              id="search-q"
              name="q"
              type="search"
              defaultValue={q}
              maxLength={200}
              placeholder="useEffect, ERR_CONNECTION_RESET, C#…"
              data-testid="search-q"
            />
            <button type="submit" data-testid="search-submit">
              Search
            </button>
          </div>
          <div className="facets">
            {/* A filter with nothing to choose is left out. */}
            {topics.length ? (
              <label>
                Topic
                <select name="topic" defaultValue={filters.topic ?? ""} data-testid="facet-topic">
                  <option value="">Any</option>
                  {topics.map((t) => (
                    <option key={t.id} value={t.slug}>
                      {t.parentId ? `— ${t.name}` : t.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {technologies.length ? (
              <label>
                Technology
                <select name="technology" defaultValue={filters.technology ?? ""} data-testid="facet-technology">
                  <option value="">Any</option>
                  {technologies.map((t) => (
                    <option key={t.id} value={t.slug}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label>
              Level
              <select name="level" defaultValue={filters.level ?? ""} data-testid="facet-level">
                <option value="">Any</option>
                {LEVELS.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Language
              <select name="language" defaultValue={filters.language ?? ""}>
                <option value="">Any</option>
                {Object.entries(LANGUAGES).map(([code, name]) => (
                  <option key={code} value={code}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </form>

        {error === "rate_limited" ? (
          <div className="notice bad" role="alert" data-testid="rate-limited">
            Too many searches in a short time. Wait a moment and try again.
          </div>
        ) : error ? (
          <div className="notice bad" role="alert">
            Search is unavailable right now. Try again in a moment.
          </div>
        ) : null}
        {page && page.items.length === 0 ? (
          <p className="muted" data-testid="no-results">
            Nothing published matches that. Try fewer words, or another spelling.
          </p>
        ) : null}
        {page && page.items.length ? <SearchResults hits={page.items} /> : null}
        <Pager
          after={one(sp.after)}
          next={page?.next ?? null}
          base={base}
          label="More results"
          first="← First results"
        />
      </main>
    </>
  );
}
