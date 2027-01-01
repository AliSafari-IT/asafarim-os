import Link from "next/link";
import { TopBar } from "@/components/TopBar";

export default function NotFound() {
  return (
    <>
      <TopBar />
      <main data-testid="not-found">
        <h1>This page doesn&apos;t exist</h1>
        <p className="lead">The address may be mistyped, or what was here is no longer published.</p>
        <p>
          <Link href="/library">Browse the library</Link> or <Link href="/">start from the home page</Link>.
        </p>
      </main>
    </>
  );
}
