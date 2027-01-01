/** One line of a list: what it is, what it's about, one fact. A rule above, no box. Use inside <ul className="rows">. */
import Link from "next/link";
import type { ReactNode } from "react";

export function ListRow({
  href,
  title,
  text,
  fact,
  testId,
}: {
  href: string;
  title: string;
  text?: ReactNode;
  fact?: ReactNode;
  testId?: string;
}) {
  return (
    <li className="row" data-testid={testId}>
      <h3>
        <Link href={href}>{title}</Link>
      </h3>
      <p>{text}</p>
      <p className="row-fact">{fact}</p>
    </li>
  );
}
