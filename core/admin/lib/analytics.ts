/**
 * The Analytics page's source: the self-hosted Umami at analytics.asafarim.site (core/analytics/README.md), read on
 * the server with `os-admin-reader`, a view-only Umami account that can read the ASafariM.SITE team's websites and nothing
 * else. Its password (UMAMI_READER_PASSWORD) and its token never reach the browser.
 *
 * The pure parts (periods, buckets, totals, formatting) are unit-tested in test/analytics.test.ts.
 */

export const PERIODS = [
  { id: "24h", label: "24 hours", ms: 86_400_000, unit: "hour" },
  { id: "7d", label: "7 days", ms: 7 * 86_400_000, unit: "day" },
  { id: "30d", label: "30 days", ms: 30 * 86_400_000, unit: "day" },
] as const;
export type Period = (typeof PERIODS)[number];

export const periodFor = (id: string | undefined): Period => PERIODS.find((p) => p.id === id) ?? PERIODS[1];

export interface Website {
  id: string;
  name: string;
  domain: string;
}

export interface Stats {
  pageviews: number;
  visitors: number;
  visits: number;
  bounces: number;
  totaltime: number;
}

export interface SiteRow {
  site: Website;
  stats: Stats;
  previous: Stats;
  live: number;
}

export interface Point {
  x: string;
  y: number;
}

export interface Bucket {
  /** ISO start of the hour or the day, UTC. */
  at: string;
  pageviews: number;
  visitors: number;
}

export interface AnalyticsConfig {
  apiUrl: string;
  dashboardUrl: string;
  username: string;
  password: string;
}

/** Null when the console isn't connected to analytics (no password, or no API address). */
export function analyticsConfig(env: Record<string, string | undefined> = process.env): AnalyticsConfig | null {
  const apiUrl = env.UMAMI_API_URL?.trim();
  const password = env.UMAMI_READER_PASSWORD?.trim();
  if (!apiUrl || !password) return null;
  return {
    apiUrl: apiUrl.replace(/\/+$/, ""),
    dashboardUrl: (env.UMAMI_DASHBOARD_URL?.trim() || "https://analytics.asafarim.site").replace(/\/+$/, ""),
    username: env.UMAMI_READER_USERNAME?.trim() || "os-admin-reader",
    password,
  };
}

const ZERO: Stats = { pageviews: 0, visitors: 0, visits: 0, bounces: 0, totaltime: 0 };

const num = (v: unknown) => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(n) ? n : 0;
};

export function toStats(raw: unknown): Stats {
  const r = (raw ?? {}) as Record<string, unknown>;
  // Umami 2 answered { pageviews: { value, prev } }; 3 answers plain numbers. Read both.
  const pick = (k: keyof Stats) => {
    const v = r[k];
    return v && typeof v === "object" ? num((v as { value?: unknown }).value) : num(v);
  };
  return {
    pageviews: pick("pageviews"),
    visitors: pick("visitors"),
    visits: pick("visits"),
    bounces: pick("bounces"),
    totaltime: pick("totaltime"),
  };
}

export function sumStats(list: readonly Stats[]): Stats {
  return list.reduce(
    (a, s) => ({
      pageviews: a.pageviews + s.pageviews,
      visitors: a.visitors + s.visitors,
      visits: a.visits + s.visits,
      bounces: a.bounces + s.bounces,
      totaltime: a.totaltime + s.totaltime,
    }),
    ZERO,
  );
}

/** Share of visits that saw one page, 0 to 100; null without visits. */
export const bounceRate = (s: Stats) => (s.visits ? Math.round((s.bounces / s.visits) * 100) : null);

/** Average time per visit, as "1m 05s" / "42s"; "–" without visits. */
export function avgVisit(s: Stats): string {
  if (!s.visits) return "–";
  const secs = Math.round(s.totaltime / s.visits);
  const m = Math.floor(secs / 60);
  return m ? `${m}m ${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
}

/** Change against the previous period of the same length: "+12%", "−8%", "new" (was 0), or "" (both 0). */
export function change(now: number, before: number): { text: string; tone: "up" | "down" | "flat" } {
  if (!before) return now ? { text: "new", tone: "up" } : { text: "", tone: "flat" };
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return { text: "±0%", tone: "flat" };
  return pct > 0 ? { text: `+${pct}%`, tone: "up" } : { text: `−${Math.abs(pct)}%`, tone: "down" };
}

export const formatCount = (n: number) => n.toLocaleString("en-GB");

/** The bucket starts of a period, oldest first, in UTC: every hour of the last 24, or every day. */
export function bucketStarts(period: Period, now: Date): string[] {
  const out: string[] = [];
  if (period.unit === "hour") {
    const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours());
    for (let i = 23; i >= 0; i--) out.push(new Date(end - i * 3_600_000).toISOString().replace(".000Z", "Z"));
  } else {
    const days = Math.round(period.ms / 86_400_000);
    const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    for (let i = days - 1; i >= 0; i--) out.push(new Date(end - i * 86_400_000).toISOString().replace(".000Z", "Z"));
  }
  return out;
}

/** "2026-11-29T12:00:00Z", "2026-11-29 12:00:00" or a Date-parsable value → the same ISO key as bucketStarts. */
export function bucketKey(x: string): string | null {
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(x) ? x : `${x.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace(".000Z", "Z");
}

/** Every website's series added up into the period's buckets; a value outside the period is dropped. */
export function mergeSeries(
  starts: readonly string[],
  series: readonly { pageviews: readonly Point[]; sessions: readonly Point[] }[],
): Bucket[] {
  const at = new Map(starts.map((s) => [s, { at: s, pageviews: 0, visitors: 0 } as Bucket]));
  for (const s of series) {
    for (const p of s.pageviews) {
      const b = at.get(bucketKey(p.x) ?? "");
      if (b) b.pageviews += num(p.y);
    }
    for (const p of s.sessions) {
      const b = at.get(bucketKey(p.x) ?? "");
      if (b) b.visitors += num(p.y);
    }
  }
  return [...at.values()];
}

/** Top lists of several websites added up by label, biggest first. */
export function mergeTop(lists: readonly (readonly Point[])[], limit = 10): Point[] {
  const sums = new Map<string, number>();
  for (const list of lists)
    for (const p of list) sums.set(p.x || "(none)", (sums.get(p.x || "(none)") ?? 0) + num(p.y));
  return [...sums.entries()]
    .map(([x, y]) => ({ x, y }))
    .sort((a, b) => b.y - a.y || a.x.localeCompare(b.x))
    .slice(0, limit);
}

export class AnalyticsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** The view-only session's token, kept in this server process and renewed when Umami refuses it. */
let cachedToken: { key: string; token: string } | null = null;

export function analyticsApi(config: AnalyticsConfig, fetchImpl: typeof fetch = fetch) {
  const key = `${config.apiUrl}|${config.username}`;

  async function login(): Promise<string> {
    const res = await fetchImpl(`${config.apiUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ username: config.username, password: config.password }),
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new AnalyticsError("Umami refused the console's read-only sign-in.", res.status);
    const body = (await res.json()) as { token?: string };
    if (!body.token) throw new AnalyticsError("Umami answered the sign-in without a token.");
    cachedToken = { key, token: body.token };
    return body.token;
  }

  async function get<T>(pathname: string, retry = true): Promise<T> {
    const token = cachedToken?.key === key ? cachedToken.token : await login();
    const res = await fetchImpl(`${config.apiUrl}${pathname}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401 && retry) {
      cachedToken = null;
      return get<T>(pathname, false);
    }
    if (!res.ok) throw new AnalyticsError(`Umami answered ${res.status} for ${pathname.split("?")[0]}.`, res.status);
    return (await res.json()) as T;
  }

  // From the start of the chart's first bucket to now, so the numbers and the chart count the same page views (and
  // "7 days" is today plus the 6 days before, as in Umami's own dashboard). An end in the future would make Umami
  // compare only the elapsed part of the previous period.
  const range = (period: Period, now: number) => ({
    startAt: Date.parse(bucketStarts(period, new Date(now))[0]!),
    endAt: now,
  });
  const qs = (o: Record<string, string | number>) =>
    new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)]));

  return {
    async websites(): Promise<Website[]> {
      const body = await get<{ data?: Website[] } | Website[]>("/api/websites?includeTeams=1&pageSize=200");
      const list = Array.isArray(body) ? body : (body.data ?? []);
      return list
        .map((w) => ({ id: w.id, name: w.name, domain: w.domain }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async stats(id: string, period: Period, now = Date.now()): Promise<{ stats: Stats; previous: Stats }> {
      const r = range(period, now);
      const body = await get<Record<string, unknown>>(`/api/websites/${id}/stats?${qs({ ...r, compare: "prev" })}`);
      return { stats: toStats(body), previous: toStats(body.comparison) };
    },
    async live(id: string): Promise<number> {
      const body = await get<{ visitors?: unknown } | { visitors?: unknown }[]>(`/api/websites/${id}/active`);
      return num(Array.isArray(body) ? body[0]?.visitors : body.visitors);
    },
    async series(id: string, period: Period, now = Date.now()) {
      const r = range(period, now);
      const body = await get<{ pageviews?: Point[]; sessions?: Point[] }>(
        `/api/websites/${id}/pageviews?${qs({ ...r, unit: period.unit, timezone: "UTC" })}`,
      );
      return { pageviews: body.pageviews ?? [], sessions: body.sessions ?? [] };
    },
    /** Umami cuts each site's list at `limit`: ask for more when several sites' lists are added up and cut again. */
    async top(
      id: string,
      type: "path" | "referrer" | "country" | "browser",
      period: Period,
      now = Date.now(),
      limit = 10,
    ) {
      const r = range(period, now);
      const body = await get<Point[]>(`/api/websites/${id}/metrics?${qs({ ...r, type, limit })}`);
      return Array.isArray(body) ? body : [];
    },
  };
}

/** For tests: forget the cached token. */
export const resetAnalyticsToken = () => {
  cachedToken = null;
};
