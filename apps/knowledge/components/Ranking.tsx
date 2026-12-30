/**
 * A ranking (lib/rankings.ts) as one real table: rank, username and score, with a thin bar behind no meaning of its
 * own (the number is beside it). It only ever receives what everyone may see.
 */
import Link from "next/link";
import { LearnerAvatar } from "@/components/Avatar";
import type { Board, BoardRow } from "@/lib/rankings";

function Row({ row }: { row: BoardRow }) {
  return (
    <tr className={row.me ? "is-me" : undefined} data-testid={row.me ? "ranking-me" : "ranking-row"}>
      <td className="ranking-rank">{row.rank}</td>
      <th scope="row">
        <span className="learner-name">
          <LearnerAvatar avatar={row.avatar} username={row.username} />
          <span>{row.username}</span>
          {row.me ? <span className="chip level">You</span> : null}
        </span>
      </th>
      <td>
        <span className="ranking-score">
          <span className="ranking-bar" aria-hidden="true">
            <span style={{ width: `${row.score}%` }} />
          </span>
          {row.score}%
        </span>
      </td>
    </tr>
  );
}

export function RankingTable({ board, caption, limit }: { board: Board; caption: string; limit?: number }) {
  const top = limit ? board.top.filter((r) => r.rank <= limit) : board.top;
  const mine = board.mine ?? (limit ? board.top.find((r) => r.me && r.rank > limit) : null);
  return (
    <table className="ranking" data-testid="ranking">
      <caption className="visually-hidden">{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Rank</th>
          <th scope="col">Learner</th>
          <th scope="col">Best score</th>
        </tr>
      </thead>
      <tbody>
        {top.map((r) => (
          <Row key={r.username} row={r} />
        ))}
      </tbody>
      {mine ? (
        <tbody data-testid="ranking-mine">
          <tr>
            <th scope="colgroup" colSpan={3} className="ranking-gap">
              Your rank
            </th>
          </tr>
          <Row row={mine} />
        </tbody>
      ) : null}
    </table>
  );
}

export function ScoringNote() {
  return (
    <p className="muted" data-testid="scoring-note">
      Each learner&apos;s best score on the course assessment, graded by the server. Only attempts finished in time, on
      the questions as they are now, count: when the questions change, the ranking starts again. Equal scores share a
      rank. Reading, clicks, time online and the number of attempts never count.
    </p>
  );
}

/** Exactly what others will see, before anyone agrees to it. */
export function BoardPreview({ row, username }: { row: BoardRow | null; username: string }) {
  return row ? (
    <dl className="ranking-preview" data-testid="ranking-preview">
      <div>
        <dt>Rank</dt>
        <dd>{row.rank}</dd>
      </div>
      <div>
        <dt>Learner</dt>
        <dd className="learner-name">
          <LearnerAvatar avatar={row.avatar} username={row.username} />
          <span>{row.username}</span>
        </dd>
      </div>
      <div>
        <dt>Best score</dt>
        <dd>{row.score}%</dd>
      </div>
    </dl>
  ) : (
    <p data-testid="ranking-preview">
      <strong>{username}</strong>, with your rank and best score once you have one.
    </p>
  );
}

export function TopLearners({ course, board }: { course: { slug: string; title: string }; board: Board }) {
  return (
    <section className="card" aria-labelledby="top-learners-heading" data-testid="top-learners">
      <div className="section-head">
        <h2 id="top-learners-heading">Top learners</h2>
        <Link href={`/courses/${course.slug}/rankings`}>See the ranking →</Link>
      </div>
      <p className="muted">{course.title}, best assessment score. Everyone here chose to take part.</p>
      <RankingTable board={board} caption={`Top learners in ${course.title}`} limit={5} />
    </section>
  );
}
