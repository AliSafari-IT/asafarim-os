/**
 * The Analytics page's trend chart: page views per hour or per day as plain HTML bars (the Audit chart's styles, no
 * chart library, nothing in the browser), with visitors in the tooltip and the same numbers as a table for screen
 * readers.
 */
import type { Bucket, Period } from "@/lib/analytics";
import { formatCount } from "@/lib/analytics";

const label = (at: string, unit: Period["unit"]) => {
  const d = new Date(at);
  if (unit === "hour") return `${String(d.getUTCHours()).padStart(2, "0")}:00`;
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}`;
};
const tick = (at: string, unit: Period["unit"]) =>
  unit === "hour" ? String(new Date(at).getUTCHours()).padStart(2, "0") : String(new Date(at).getUTCDate());

export function TrafficChart({ buckets, period, caption }: { buckets: Bucket[]; period: Period; caption: string }) {
  const max = Math.max(1, ...buckets.map((b) => b.pageviews));
  const views = buckets.reduce((n, b) => n + b.pageviews, 0);
  return (
    <figure className="chart" data-testid="analytics-chart">
      <figcaption>
        <strong>{caption}</strong>
        <ul className="legend">
          <li>
            <span className="swatch s-views" aria-hidden="true" />
            Page views <span className="muted">({formatCount(views)})</span>
          </li>
        </ul>
      </figcaption>
      <div
        className={`bars${buckets.length > 16 ? " bars-dense" : ""}`}
        role="img"
        aria-label={`${caption}: ${formatCount(views)} page views.`}
        style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))` }}
      >
        {buckets.map((b, i) => (
          <div
            className="bar-col"
            key={b.at}
            title={`${label(b.at, period.unit)}: ${formatCount(b.pageviews)} page views, ${formatCount(b.visitors)} visitors`}
          >
            <div className="bar" style={{ height: `${(b.pageviews / max) * 100}%` }}>
              {b.pageviews ? <span className="seg s-views" style={{ flexGrow: 1 }} /> : null}
            </div>
            <span className={`bar-day${i % 2 ? " odd" : ""}`}>{tick(b.at, period.unit)}</span>
          </div>
        ))}
      </div>
      <details className="chart-table">
        <summary>Show the numbers</summary>
        <div className="os-table-wrap">
          <table className="os-table">
            <caption className="visually-hidden">{caption}</caption>
            <thead>
              <tr>
                <th scope="col">{period.unit === "hour" ? "Hour (UTC)" : "Day"}</th>
                <th scope="col">Page views</th>
                <th scope="col">Visitors</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((b) => (
                <tr key={b.at}>
                  <th scope="row" className="os-nowrap">
                    {label(b.at, period.unit)}
                  </th>
                  <td>{formatCount(b.pageviews)}</td>
                  <td>{formatCount(b.visitors)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
