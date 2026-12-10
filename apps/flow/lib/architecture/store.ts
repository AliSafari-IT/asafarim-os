/**
 * Architecture analyses on Flow's database (#499, table `repo_analyses`, migration 9): save, list, read,
 * add the AI's behaviour, delete; the per-person limit, and keeping only the newest KEEP.
 */
import { ulid } from "@asafarim/app-sdk/events";
import { rowsOf, type Queryable } from "../settings";
import type { Architecture, InferredBehaviour, Sequence } from "./types";

/** Analyses a person may start an hour (each reads up to ~150 files and trees from the host). */
export const PER_HOUR = 20;
/** Analyses kept; older ones are deleted when a new one is saved. */
export const KEEP = 200;
export const README_KEPT_BYTES = 8 * 1024;
export const ANALYSIS_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export interface AnalysisSummary {
  id: string;
  host: "github" | "gitlab";
  repo: string;
  ref: string;
  commit: string;
  private: boolean;
  components: number;
  packages: number;
  createdAt: Date;
  createdBy: string;
}

export interface Analysis extends AnalysisSummary {
  result: Architecture;
  readme: string;
  behaviour: InferredBehaviour | null;
  behaviourAt: Date | null;
}

export async function analysesThisHour(q: Queryable, subject: string, now = new Date()): Promise<number> {
  const rows = await rowsOf(q, `SELECT count(*) AS n FROM repo_analyses WHERE created_by = $1 AND created_at > $2`, [
    subject,
    new Date(now.getTime() - 60 * 60_000),
  ]);
  return Number(rows[0]?.n ?? 0);
}

export async function saveAnalysis(
  q: Queryable,
  a: {
    host: "github" | "gitlab";
    repo: string;
    ref: string;
    commit: string;
    private: boolean;
    result: Architecture;
    readme: string;
    createdBy: string;
  },
): Promise<string> {
  const id = ulid();
  const readme = Buffer.from(a.readme, "utf8").subarray(0, README_KEPT_BYTES).toString("utf8").replace(/�$/, "");
  await q.query(
    `INSERT INTO repo_analyses (id, host, repo, ref, commit_sha, private, result, readme, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, a.host, a.repo, a.ref, a.commit, a.private, JSON.stringify(a.result), readme, a.createdBy],
  );
  await q.query(
    `DELETE FROM repo_analyses WHERE id IN (SELECT id FROM repo_analyses ORDER BY created_at DESC OFFSET $1)`,
    [KEEP],
  );
  return id;
}

const SUMMARY = `id, host, repo, ref, commit_sha, private, created_at, created_by,
  jsonb_array_length(result->'system'->'nodes') AS components,
  jsonb_array_length(result->'packages'->'nodes') AS packages`;

function summaryOf(r: Record<string, unknown>): AnalysisSummary {
  return {
    id: String(r.id),
    host: r.host as "github" | "gitlab",
    repo: String(r.repo),
    ref: String(r.ref),
    commit: String(r.commit_sha),
    private: r.private === true,
    components: Number(r.components ?? 0),
    packages: Number(r.packages ?? 0),
    createdAt: r.created_at as Date,
    createdBy: String(r.created_by),
  };
}

export async function listAnalyses(q: Queryable, limit = 50): Promise<AnalysisSummary[]> {
  return (await rowsOf(q, `SELECT ${SUMMARY} FROM repo_analyses ORDER BY created_at DESC LIMIT $1`, [limit])).map(
    summaryOf,
  );
}

export async function getAnalysis(q: Queryable, id: string): Promise<Analysis | null> {
  if (!ANALYSIS_ID.test(id)) return null;
  const r = (
    await rowsOf(q, `SELECT ${SUMMARY}, result, readme, behaviour, behaviour_at FROM repo_analyses WHERE id = $1`, [id])
  )[0];
  if (!r) return null;
  return {
    ...summaryOf(r),
    result: r.result as Architecture,
    readme: String(r.readme ?? ""),
    behaviour: (r.behaviour as InferredBehaviour | null) ?? null,
    behaviourAt: (r.behaviour_at as Date | null) ?? null,
  };
}

export async function setBehaviour(q: Queryable, id: string, flows: Sequence[], model: string): Promise<void> {
  const behaviour: InferredBehaviour = { flows, model };
  await q.query(`UPDATE repo_analyses SET behaviour = $2, behaviour_at = now() WHERE id = $1`, [
    id,
    JSON.stringify(behaviour),
  ]);
}

export async function deleteAnalysis(q: Queryable, id: string): Promise<boolean> {
  if (!ANALYSIS_ID.test(id)) return false;
  const r = await q.query(`DELETE FROM repo_analyses WHERE id = $1 RETURNING id`, [id]);
  return (r as { rows: unknown[] }).rows.length > 0;
}
