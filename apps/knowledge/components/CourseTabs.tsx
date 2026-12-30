/** A course's pages: the course itself and, when it has an assessment, its ranking. */
import Link from "next/link";

export function CourseTabs({ slug, current }: { slug: string; current: "course" | "rankings" }) {
  const tabs = [
    { key: "course", href: `/courses/${slug}`, label: "Course" },
    { key: "rankings", href: `/courses/${slug}/rankings`, label: "Rankings" },
  ];
  return (
    <nav className="studio-tabs course-tabs" aria-label="Course pages" data-testid="course-tabs">
      {tabs.map((t) => (
        <Link key={t.key} href={t.href} aria-current={t.key === current ? "page" : undefined}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
