"use client";
/**
 * "On this page": an article's sections, for three or more. Beside the text on a wide screen, with the section being
 * read marked; a closed disclosure above it on a narrower one. Plain links, so it works before any script runs.
 */
import { useEffect, useState } from "react";
import type { ContentsEntry } from "@/lib/doc";

export const MIN_SECTIONS = 3;

function Links({ entries, current }: { entries: ContentsEntry[]; current?: string }) {
  return (
    <ul>
      {entries.map((e) => (
        <li key={e.id} className={e.sub ? "sub" : undefined}>
          <a href={`#${e.id}`} aria-current={e.id === current ? "true" : undefined}>
            {e.text}
          </a>
        </li>
      ))}
    </ul>
  );
}

export function ContentsDisclosure({ entries }: { entries: ContentsEntry[] }) {
  if (entries.length < MIN_SECTIONS) return null;
  return (
    <details className="contents-fold" data-testid="contents-fold">
      <summary>On this page</summary>
      <Links entries={entries} />
    </details>
  );
}

export function Contents({ entries }: { entries: ContentsEntry[] }) {
  const [current, setCurrent] = useState<string>();
  useEffect(() => {
    if (entries.length < MIN_SECTIONS) return;
    // The section being read is the last heading above the top third of the window.
    const update = () => {
      const line = window.innerHeight / 3;
      setCurrent(
        entries.findLast((e) => (document.getElementById(e.id)?.getBoundingClientRect().top ?? line) < line)?.id,
      );
    };
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [entries]);
  if (entries.length < MIN_SECTIONS) return null;
  return (
    <nav className="contents" aria-labelledby="contents-title" data-testid="contents">
      <p id="contents-title">On this page</p>
      <Links entries={entries} current={current} />
    </nav>
  );
}
