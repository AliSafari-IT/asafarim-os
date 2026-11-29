import { afterEach, describe, expect, it } from "vitest";
import {
  PERIODS,
  analyticsApi,
  analyticsConfig,
  avgVisit,
  bounceRate,
  bucketKey,
  bucketStarts,
  change,
  mergeSeries,
  mergeTop,
  periodFor,
  resetAnalyticsToken,
  sumStats,
  toStats,
} from "../lib/analytics";

afterEach(() => resetAnalyticsToken());

describe("analyticsConfig", () => {
  it("is off without the reader password or the API address", () => {
    expect(analyticsConfig({ UMAMI_API_URL: "http://os-analytics:3000" })).toBeNull();
    expect(analyticsConfig({ UMAMI_READER_PASSWORD: "x" })).toBeNull();
  });
  it("reads the address, the dashboard and the read-only account", () => {
    expect(analyticsConfig({ UMAMI_API_URL: "http://os-analytics:3000/", UMAMI_READER_PASSWORD: " pw " })).toEqual({
      apiUrl: "http://os-analytics:3000",
      dashboardUrl: "https://analytics.asafarim.site",
      username: "os-admin-reader",
      password: "pw",
    });
  });
});

describe("numbers", () => {
  it("reads Umami 3's plain numbers and Umami 2's { value } objects", () => {
    expect(toStats({ pageviews: 3, visitors: "2", visits: 2, bounces: 1, totaltime: 90 })).toEqual({
      pageviews: 3,
      visitors: 2,
      visits: 2,
      bounces: 1,
      totaltime: 90,
    });
    expect(toStats({ pageviews: { value: 5, prev: 1 } }).pageviews).toBe(5);
    expect(toStats(undefined)).toEqual({ pageviews: 0, visitors: 0, visits: 0, bounces: 0, totaltime: 0 });
  });

  it("adds sites up, and derives bounce rate and the average visit", () => {
    const s = sumStats([
      { pageviews: 10, visitors: 4, visits: 5, bounces: 2, totaltime: 300 },
      { pageviews: 2, visitors: 1, visits: 1, bounces: 1, totaltime: 5 },
    ]);
    expect(s).toEqual({ pageviews: 12, visitors: 5, visits: 6, bounces: 3, totaltime: 305 });
    expect(bounceRate(s)).toBe(50);
    expect(avgVisit(s)).toBe("51s");
    expect(avgVisit({ ...s, totaltime: 600 })).toBe("1m 40s");
    expect(bounceRate({ ...s, visits: 0 })).toBeNull();
    expect(avgVisit({ ...s, visits: 0 })).toBe("–");
  });

  it("says how a count changed against the period before", () => {
    expect(change(12, 10)).toEqual({ text: "+20%", tone: "up" });
    expect(change(8, 10)).toEqual({ text: "−20%", tone: "down" });
    expect(change(10, 10)).toEqual({ text: "±0%", tone: "flat" });
    expect(change(3, 0)).toEqual({ text: "new", tone: "up" });
    expect(change(0, 0)).toEqual({ text: "", tone: "flat" });
  });
});

describe("periods and buckets", () => {
  const now = new Date("2026-11-29T12:34:56Z");

  it("defaults to 7 days, and knows only its three periods", () => {
    expect(periodFor(undefined).id).toBe("7d");
    expect(periodFor("24h").unit).toBe("hour");
    expect(periodFor("1y").id).toBe("7d");
    expect(PERIODS.map((p) => p.id)).toEqual(["24h", "7d", "30d"]);
  });

  it("makes 24 hourly or 7 and 30 daily buckets, oldest first, ending with the current one", () => {
    const hours = bucketStarts(periodFor("24h"), now);
    expect(hours).toHaveLength(24);
    expect(hours.at(-1)).toBe("2026-11-29T12:00:00Z");
    expect(hours[0]).toBe("2026-11-28T13:00:00Z");
    const days = bucketStarts(periodFor("7d"), now);
    expect(days).toEqual([
      "2026-11-23T00:00:00Z",
      "2026-11-24T00:00:00Z",
      "2026-11-25T00:00:00Z",
      "2026-11-26T00:00:00Z",
      "2026-11-27T00:00:00Z",
      "2026-11-28T00:00:00Z",
      "2026-11-29T00:00:00Z",
    ]);
    expect(bucketStarts(periodFor("30d"), now)).toHaveLength(30);
  });

  it("reads Umami's x values with or without a zone", () => {
    expect(bucketKey("2026-11-29T00:00:00Z")).toBe("2026-11-29T00:00:00Z");
    expect(bucketKey("2026-11-29 12:00:00")).toBe("2026-11-29T12:00:00Z");
    expect(bucketKey("not a date")).toBeNull();
  });

  it("adds every site's series into the buckets and drops values outside them", () => {
    const starts = bucketStarts(periodFor("7d"), now);
    const merged = mergeSeries(starts, [
      { pageviews: [{ x: "2026-11-29T00:00:00Z", y: 3 }], sessions: [{ x: "2026-11-29T00:00:00Z", y: 1 }] },
      {
        pageviews: [
          { x: "2026-11-29 00:00:00", y: 2 },
          { x: "2026-11-01T00:00:00Z", y: 99 },
        ],
        sessions: [],
      },
    ]);
    expect(merged.at(-1)).toEqual({ at: "2026-11-29T00:00:00Z", pageviews: 5, visitors: 1 });
    expect(merged.reduce((n, b) => n + b.pageviews, 0)).toBe(5);
  });

  it("merges top lists by label, biggest first", () => {
    expect(
      mergeTop([
        [
          { x: "google.com", y: 2 },
          { x: "", y: 1 },
        ],
        [
          { x: "google.com", y: 3 },
          { x: "github.com", y: 4 },
        ],
      ]),
    ).toEqual([
      { x: "google.com", y: 5 },
      { x: "github.com", y: 4 },
      { x: "(none)", y: 1 },
    ]);
  });
});

describe("analyticsApi", () => {
  const config = { apiUrl: "http://umami", dashboardUrl: "https://a", username: "os-admin-reader", password: "pw" };

  function fakeFetch(answers: Record<string, () => Response>) {
    const calls: string[] = [];
    const impl = (async (url: string, init?: RequestInit) => {
      const path = url.replace("http://umami", "");
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      calls.push(`${init?.method ?? "GET"} ${path.split("?")[0]} ${auth}`.trim());
      const key = Object.keys(answers).find((k) => path.startsWith(k));
      return key ? answers[key]!() : new Response("{}", { status: 404 });
    }) as typeof fetch;
    return { impl, calls };
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("signs in once, reuses the token, and lists the team's websites sorted by name", async () => {
    let n = 0;
    const { impl, calls } = fakeFetch({
      "/api/auth/login": () => json({ token: `t${++n}` }),
      "/api/websites?": () =>
        json({
          data: [
            { id: "2", name: "ResuMatch", domain: "resumatch.asafarim.com", teamId: "x" },
            { id: "1", name: "Hub", domain: "hub.asafarim.com" },
          ],
        }),
    });
    const api = analyticsApi(config, impl);
    expect(await api.websites()).toEqual([
      { id: "1", name: "Hub", domain: "hub.asafarim.com" },
      { id: "2", name: "ResuMatch", domain: "resumatch.asafarim.com" },
    ]);
    await api.websites();
    expect(calls).toEqual(["POST /api/auth/login", "GET /api/websites Bearer t1", "GET /api/websites Bearer t1"]);
  });

  it("signs in again once when Umami refuses the token, then gives up with an error", async () => {
    let n = 0;
    const { impl, calls } = fakeFetch({
      "/api/auth/login": () => json({ token: `t${++n}` }),
      "/api/websites/1/active": () => json({ error: "no" }, 401),
    });
    const api = analyticsApi(config, impl);
    await expect(api.live("1")).rejects.toThrow(/401/);
    expect(calls).toEqual([
      "POST /api/auth/login",
      "GET /api/websites/1/active Bearer t1",
      "POST /api/auth/login",
      "GET /api/websites/1/active Bearer t2",
    ]);
  });

  it("a refused sign-in is an error that names no password", async () => {
    const { impl } = fakeFetch({ "/api/auth/login": () => json({}, 401) });
    await expect(analyticsApi(config, impl).websites()).rejects.toThrow(/refused the console's read-only sign-in/);
  });

  it("asks for stats with the previous period, and reads both", async () => {
    let asked = "";
    const impl = (async (url: string) => {
      if (url.includes("/login")) return json({ token: "t" });
      asked = url;
      return json({ pageviews: 4, visitors: 2, visits: 3, bounces: 1, totaltime: 10, comparison: { pageviews: 2 } });
    }) as typeof fetch;
    const r = await analyticsApi(config, impl).stats("1", periodFor("24h"), Date.UTC(2026, 10, 29, 12));
    expect(r.stats.pageviews).toBe(4);
    expect(r.previous.pageviews).toBe(2);
    const q = new URL(asked).searchParams;
    expect(q.get("compare")).toBe("prev");
    // From the first hour of the chart (13:00 the day before) to now, never later.
    expect(Number(q.get("startAt"))).toBe(Date.UTC(2026, 10, 28, 13));
    expect(Number(q.get("endAt"))).toBe(Date.UTC(2026, 10, 29, 12));
  });
});
