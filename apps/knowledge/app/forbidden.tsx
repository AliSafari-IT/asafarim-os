import Link from "next/link";
import { signOutAction } from "./actions";

/** 403: signed in, but without the author role (knowledge.content.create). A plain page: no drafts, titles or counts. */
export default function Forbidden() {
  return (
    <main className="signin" data-testid="forbidden">
      <div className="card">
        <h1>The Studio is for authors</h1>
        <p className="muted">
          Your account can read and learn here, but not write. To publish, ask the site&apos;s administrator to make you
          an author.
        </p>
        <p>
          <Link href="/">Go to the home page</Link>
        </p>
        <form action={signOutAction}>
          <button type="submit" className="secondary">
            Sign out
          </button>
        </form>
      </div>
    </main>
  );
}
