import Link from "next/link";
import { Kpi, RankList } from "@/components/AuditParts";
import { TrafficChart } from "@/components/AnalyticsParts";
import {
  AnalyticsError,
  PERIODS,
  analyticsApi,
  analyticsConfig,
  avgVisit,
  bounceRate,
  bucketStarts,
  change,
  formatCount,
  mergeSeries,
  mergeTop,
  periodFor,
  sumStats,
  type Point,
  type SiteRow,
  type Website,
} from "@/lib/analytics";
import { requireAdmin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const metadata = { title: "Analytics · Admin · ASafariM OS" };

function NotConnected() {
  return (
    <p className="notice warn" data-testid="analytics-not-connected">
      Analytics isn&apos;t connected yet. The console reads the self-hosted Umami at analytics.asafarim.site with a
      read-only account, and needs its password as <code>UMAMI_READER_PASSWORD</code>.{" "}
      <code>node deploy/analytics/new-env.mjs</code> writes it (deploy/README.md,
      &ldquo;analytics.asafarim.site&rdquo;).
    </p>
  );
}

const href = (o: { period: string; site?: string }) =>
  `/admin/analytics?${new URLSearchParams({ period: o.period, ...(o.site ? { site: o.site } : {}) })}`;

const pct = (n: number | null) => (n === null ? "–" : `${n}%`);

export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await requireAdmin();
  const params = await searchParams;
  const period = periodFor(params.period);
  const config = analyticsConfig();

  if (!config) {
    return (
      <>
        <h2>Analytics</h2>
        <NotConnected />
      </>
    );
  }

  const api = analyticsApi(config);
  const now = Date.now();
  let sites: Website[];
  let rows: SiteRow[];
  let buckets;
  let pages: Point[] = [];
  let referrers: Point[] = [];
  let countries: Point[] = [];
  let browsers: Point[] = [];
  let focus: Website | undefined;
  try {
    sites = await api.websites();
    focus = sites.find((s) => s.id === params.site);
    const scope = focus ? [focus] : sites;
    // Each site's list is cut by Umami: with all apps, take more per site so the added-up top 10 is right.
    const perSite = focus ? 10 : 100;
    const [statRows, series, topPages, topReferrers, extra] = await Promise.all([
      Promise.all(
        sites.map(async (site) => {
          const [{ stats, previous }, live] = await Promise.all([api.stats(site.id, period, now), api.live(site.id)]);
          return { site, stats, previous, live };
        }),
      ),
      Promise.all(scope.map((s) => api.series(s.id, period, now))),
      Promise.all(
        scope.map(async (s) =>
          (await api.top(s.id, "path", period, now, perSite)).map((p) => ({
            x: focus ? p.x : `${s.domain}${p.x}`,
            y: p.y,
          })),
        ),
      ),
      Promise.all(scope.map((s) => api.top(s.id, "referrer", period, now, perSite))),
      focus
        ? Promise.all([api.top(focus.id, "country", period, now), api.top(focus.id, "browser", period, now)])
        : Promise.resolve([[], []] as Point[][]),
    ]);
    rows = statRows.sort((a, b) => b.stats.pageviews - a.stats.pageviews || a.site.name.localeCompare(b.site.name));
    buckets = mergeSeries(bucketStarts(period, new Date(now)), series);
    pages = mergeTop(topPages);
    referrers = mergeTop(topReferrers);
    [countries, browsers] = extra as [Point[], Point[]];
  } catch (err) {
    return (
      <>
        <h2>Analytics</h2>
        <p className="notice bad" data-testid="analytics-unavailable">
          Analytics didn&apos;t answer:{" "}
          {err instanceof AnalyticsError ? err.message : "analytics.asafarim.site could not be reached."} The sites keep
          counting; only this page is affected. <a href={config.dashboardUrl}>Open the full dashboard</a>
        </p>
      </>
    );
  }

  const shown = focus ? rows.filter((r) => r.site.id === focus.id) : rows;
  const total = sumStats(shown.map((r) => r.stats));
  const before = sumStats(shown.map((r) => r.previous));
  const live = shown.reduce((n, r) => n + r.live, 0);
  const scopeName = focus ? focus.name : "all apps";
  const dash = focus ? `${config.dashboardUrl}/websites/${focus.id}` : `${config.dashboardUrl}/websites`;
  const hint = (now: number, was: number) => {
    const c = change(now, was);
    return c.text ? `${c.text} vs the ${period.label} before` : `none in the ${period.label} before either`;
  };

  return (
    <>
      <h2>Analytics</h2>
      <p className="muted">
        Page views of every ASafariM site and app, counted on public pages only by the self-hosted Umami at
        analytics.asafarim.site. No cookies, no IP addresses. Times are UTC.{" "}
        <a href={dash} data-testid="analytics-dashboard-link">
          Open {focus ? `${focus.name} in` : "the full"} dashboard ↗
        </a>
      </p>

      <div className="row analytics-controls">
        <nav aria-label="Period" className="period">
          <span className="muted">Last</span>
          <ul className="seg-control">
            {PERIODS.map((p) => (
              <li key={p.id}>
                <Link
                  href={href({ period: p.id, site: focus?.id })}
                  aria-current={p.id === period.id ? "true" : undefined}
                >
                  {p.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        {focus ? (
          <p className="analytics-scope" data-testid="analytics-scope">
            Showing <strong>{focus.name}</strong> <span className="muted mono">{focus.domain}</span>.{" "}
            <Link href={href({ period: period.id })}>Show all apps</Link>
          </p>
        ) : null}
      </div>

      <ul className="kpis" aria-label={`${scopeName}, last ${period.label}`}>
        <Kpi value={formatCount(total.visitors)} label="Visitors" hint={hint(total.visitors, before.visitors)} />
        <Kpi value={formatCount(total.pageviews)} label="Page views" hint={hint(total.pageviews, before.pageviews)} />
        <Kpi value={formatCount(total.visits)} label="Visits" hint={hint(total.visits, before.visits)} />
        <Kpi value={pct(bounceRate(total))} label="Bounce rate" hint="visits that saw one page" />
        <Kpi value={avgVisit(total)} label="Average visit" hint="time on the site per visit" />
        <Kpi
          value={formatCount(live)}
          label="Live now"
          hint="visitors in the last 5 minutes"
          tone={live ? "good" : undefined}
        />
      </ul>

      <section className="card">
        <TrafficChart
          buckets={buckets}
          period={period}
          caption={`Page views ${period.unit === "hour" ? "per hour" : "per day"}, ${scopeName}, last ${period.label}`}
        />
      </section>

      <section aria-labelledby="apps" className="card">
        <h3 id="apps" className="card-title">
          Every app
        </h3>
        {rows.length === 0 ? (
          <p className="muted" data-testid="analytics-no-sites">
            No websites yet: the deploy creates them from deploy/analytics/websites.json.
          </p>
        ) : (
          <div className="table-wrap os-table-wrap">
            <table className="os-table os-table--stack" data-testid="analytics-table">
              <caption className="visually-hidden">Traffic per app, last {period.label}</caption>
              <thead>
                <tr>
                  <th scope="col">App</th>
                  <th scope="col">Visitors</th>
                  <th scope="col">Page views</th>
                  <th scope="col">Change</th>
                  <th scope="col">Bounce rate</th>
                  <th scope="col">Average visit</th>
                  <th scope="col">Live</th>
                  <th scope="col">
                    <span className="visually-hidden">Umami</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const c = change(r.stats.pageviews, r.previous.pageviews);
                  return (
                    <tr
                      key={r.site.id}
                      data-testid={`analytics-row-${r.site.domain}`}
                      aria-current={focus?.id === r.site.id ? "true" : undefined}
                    >
                      <th scope="row">
                        <Link href={href({ period: period.id, site: r.site.id })}>{r.site.name}</Link>{" "}
                        <span className="muted mono">{r.site.domain}</span>
                      </th>
                      <td data-label="Visitors">{formatCount(r.stats.visitors)}</td>
                      <td data-label="Page views">{formatCount(r.stats.pageviews)}</td>
                      <td data-label="Change" className={`trend trend-${c.tone}`}>
                        {c.text || <span className="muted">–</span>}
                      </td>
                      <td data-label="Bounce rate">{pct(bounceRate(r.stats))}</td>
                      <td data-label="Average visit" className="os-nowrap">
                        {avgVisit(r.stats)}
                      </td>
                      <td data-label="Live">{r.live ? <span className="badge up">{r.live}</span> : "0"}</td>
                      <td data-label="Umami">
                        <a href={`${config.dashboardUrl}/websites/${r.site.id}`} className="os-nowrap">
                          Details ↗
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="split">
        <section aria-labelledby="pages" className="card">
          <h3 id="pages" className="card-title">
            Top pages
          </h3>
          <RankList
            items={pages.map((p) => ({ key: p.x, label: <span className="mono">{p.x}</span>, count: p.y }))}
            empty="No page views in this period."
          />
        </section>
        <section aria-labelledby="referrers" className="card">
          <h3 id="referrers" className="card-title">
            Where visitors came from
          </h3>
          <RankList
            items={referrers.map((p) => ({ key: p.x, label: p.x, count: p.y }))}
            empty="No referrers in this period: direct visits only."
          />
        </section>
      </div>

      {focus ? (
        <div className="split">
          <section aria-labelledby="countries" className="card">
            <h3 id="countries" className="card-title">
              Countries
            </h3>
            <RankList
              items={countries.map((p) => ({ key: p.x, label: countryName(p.x), count: p.y }))}
              empty="No visits in this period."
            />
          </section>
          <section aria-labelledby="browsers" className="card">
            <h3 id="browsers" className="card-title">
              Browsers
            </h3>
            <RankList
              items={browsers.map((p) => ({ key: p.x, label: p.x, count: p.y }))}
              empty="No visits in this period."
            />
          </section>
        </div>
      ) : null}
    </>
  );
}

function countryName(code: string) {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}
