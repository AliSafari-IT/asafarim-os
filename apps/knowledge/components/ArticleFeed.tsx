/**
 * Published articles as cards: who wrote each one, when, and how long it takes to read. A card whose article has an
 * image shows the first one as a round thumbnail (lib/thumbnail.ts). An article that is a course's lesson says which one
 * and links to the course's first lesson, so nobody has to start at the end.
 */
import Link from "next/link";
import { ArticleByline } from "@/components/ArticleByline";
import { ArticleTags } from "@/components/ArticleTags";
import type { PublishedArticle } from "@/lib/content";
import type { LessonPlace } from "@/lib/learning";

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function LessonPlaceNote({ place }: { place: LessonPlace }) {
  return (
    <p className="lesson-place" data-testid="lesson-place">
      Lesson {place.number} of {place.total} in <Link href={`/courses/${place.courseSlug}`}>{place.courseTitle}</Link>
      {place.number > 1 ? (
        <>
          {" "}
          · <Link href={place.startHref}>Start at lesson 1</Link>
        </>
      ) : null}
    </p>
  );
}

export function ArticleFeed({
  articles,
  places,
  featureFirst = false,
  heading: Heading = "h2",
}: {
  articles: PublishedArticle[];
  places: Map<string, LessonPlace>;
  featureFirst?: boolean;
  heading?: "h2" | "h3";
}) {
  return (
    <ul className="article-list feed" data-testid="articles">
      {articles.map((a, i) => {
        const featured = featureFirst && i === 0;
        const classes = ["card", "article-card", featured ? "featured" : "", a.thumbnail ? "has-thumb" : ""];
        const place = places.get(a.id);
        return (
          <li key={a.slug} className={classes.filter(Boolean).join(" ")} data-testid="article-card">
            {a.thumbnail ? (
              // Decorative: the title link names the card, and the picture repeats what the article shows.
              // A plain <img>, like the article body: sources are /media/:id, another site, or a data: URL.
              <img
                className="article-thumb"
                src={a.thumbnail.src}
                alt=""
                loading={featured ? "eager" : "lazy"}
                decoding="async"
                referrerPolicy="no-referrer"
                data-testid="article-thumb"
              />
            ) : null}
            <div className="article-card-body">
              {featured || a.topic || a.level ? (
                <p className="chips">
                  {featured ? <span className="chip latest">Latest</span> : null}
                  {a.topic ? (
                    <Link href={`/topics/${a.topic.slug}`} className="chip">
                      {a.topic.name}
                    </Link>
                  ) : null}
                  {a.level ? <span className="chip level">{capitalise(a.level)}</span> : null}
                </p>
              ) : null}
              <Heading className="article-title">
                <Link href={`/articles/${a.slug}`}>{a.title}</Link>
              </Heading>
              {a.summary ? <p className="article-summary">{a.summary}</p> : null}
              {place ? <LessonPlaceNote place={place} /> : null}
              <ArticleTags tags={a.tags} />
              <ArticleByline
                authorName={a.authorName}
                publishedAt={a.publishedAt}
                readingMinutes={a.readingMinutes}
                compact
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
