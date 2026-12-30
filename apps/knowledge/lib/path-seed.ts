/**
 * The first learning paths, made once by migration 19 from the courses the site already has. A path is only made when
 * every course it names is published, so a fresh or partial copy starts without one and an editor adds them in the
 * Studio (/studio/paths), where these can be changed or removed too.
 */
import { randomUUID } from "node:crypto";

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export const SEED_PATHS = [
  {
    slug: "artificial-intelligence",
    title: "Artificial intelligence, from the basics",
    outcome: "Understand what AI can do, use it well in your own work, then build and test a small AI assistant.",
    prerequisites: "",
    level: "beginner",
    kind: "guided",
    courses: ["ai-foundations", "applied-ai-foundations", "ai-engineering"],
  },
  {
    slug: "build-an-ai-assistant",
    title: "Build your own AI assistant",
    outcome: "Build, test and safely deploy a help guide assistant that answers from your documents.",
    prerequisites: "AI Foundations and Applied AI Foundations, or the same knowledge from elsewhere.",
    level: "intermediate",
    kind: "project",
    courses: ["ai-engineering"],
  },
  {
    slug: "energy-forecasting",
    title: "Forecast energy use with TensorFlow",
    outcome: "Prepare real data, train a model that forecasts next-day electricity use, and plan its deployment.",
    prerequisites: "Some Python.",
    level: "intermediate",
    kind: "project",
    courses: ["energy-forecasting-with-tensorflow"],
  },
] as const;

export async function seedLearningPaths(client: Queryable): Promise<void> {
  for (const [position, p] of SEED_PATHS.entries()) {
    const { rows } = await client.query(
      "SELECT id, slug FROM courses WHERE slug = ANY($1::text[]) AND published_revision_id IS NOT NULL",
      [p.courses],
    );
    if (rows.length !== p.courses.length) continue;
    const id = randomUUID();
    await client.query(
      `INSERT INTO learning_paths (id, slug, title, outcome, prerequisites, level, kind, position, published, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, 'migration')`,
      [id, p.slug, p.title, p.outcome, p.prerequisites, p.level, p.kind, position],
    );
    for (const [i, slug] of p.courses.entries())
      await client.query("INSERT INTO learning_path_courses (path_id, course_id, position) VALUES ($1, $2, $3)", [
        id,
        rows.find((r) => r.slug === slug)!.id,
        i,
      ]);
  }
}
