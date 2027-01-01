"use client";
/** The site's few places, with the one you are in marked: a row on a wide screen, NavMenu on a phone. Same links in both. */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NavMenu } from "./NavMenu";

const PLACES = [
  { href: "/", label: "Learn", id: "home-link", under: ["/courses", "/paths", "/assessments"] },
  { href: "/library", label: "Library", id: "library-link", under: ["/library", "/articles", "/topics", "/tags"] },
  { href: "/learning", label: "My learning", id: "learning-link", under: ["/learning", "/classes"] },
];
const STUDIO = { href: "/studio", label: "Studio", id: "studio-link", under: ["/studio"] };

export function MainNav({ studio }: { studio: boolean }) {
  const path = usePathname();
  const links = [...PLACES, ...(studio ? [STUDIO] : [])].map((p) => ({
    href: p.href,
    label: p.label,
    id: p.id,
    current:
      path === p.href
        ? ("page" as const)
        : p.under.some((u) => path === u || path.startsWith(`${u}/`))
          ? ("true" as const)
          : undefined,
  }));
  return (
    <nav className="main-nav" aria-label="Main">
      {links.map((l) => (
        <Link key={l.href} href={l.href} className="nav-link" aria-current={l.current} data-testid={l.id}>
          {l.label}
        </Link>
      ))}
      <NavMenu links={links} />
    </nav>
  );
}
