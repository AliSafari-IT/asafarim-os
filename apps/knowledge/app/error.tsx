"use client";
import Link from "next/link";

/** A page that failed while it was being made (the database is away, say). No details: they are in the server's log. */
export default function PageError({ retry }: { error: Error; retry: () => void }) {
  return (
    <main className="signin" data-testid="page-error">
      <h1>This page couldn&apos;t be loaded</h1>
      <p className="lead">Something went wrong on our side. Your saved progress isn&apos;t affected.</p>
      <p className="row-buttons">
        <button type="button" onClick={retry}>
          Try again
        </button>
        <Link className="button-link secondary-link" href="/">
          Go to the home page
        </Link>
      </p>
    </main>
  );
}
