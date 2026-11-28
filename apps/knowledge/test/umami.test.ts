import { describe, expect, it } from "vitest";
import {
  DEFAULT_UMAMI_WEBSITE_ID,
  UMAMI_BEFORE_SEND,
  UMAMI_BEFORE_SEND_SCRIPT,
  umamiBeforeSend,
  umamiWebsiteId,
} from "@/lib/umami";

describe("umamiWebsiteId", () => {
  it("counts only in production builds", () => {
    expect(umamiWebsiteId({ NODE_ENV: "development" })).toBeNull();
    expect(umamiWebsiteId({ NODE_ENV: "test" })).toBeNull();
    expect(umamiWebsiteId({ NODE_ENV: "production" })).toBe(DEFAULT_UMAMI_WEBSITE_ID);
  });

  it("takes UMAMI_WEBSITE_ID, and an empty one turns counting off", () => {
    expect(umamiWebsiteId({ NODE_ENV: "production", UMAMI_WEBSITE_ID: "abc" })).toBe("abc");
    expect(umamiWebsiteId({ NODE_ENV: "production", UMAMI_WEBSITE_ID: "" })).toBeNull();
  });
});

describe("the before-send hook", () => {
  const payload = { url: "/x" };

  it("never counts the studio", () => {
    expect(umamiBeforeSend("/studio", payload)).toBeNull();
    expect(umamiBeforeSend("/studio/articles/1", payload)).toBeNull();
  });

  it("counts the public pages", () => {
    for (const path of ["/", "/articles/hello", "/courses/ai/lessons/1", "/studios-of-the-world"]) {
      expect(umamiBeforeSend(path, payload)).toBe(payload);
    }
  });

  it("runs the same rule in the browser", () => {
    const run = (pathname: string) => {
      const window: Record<string, (t: string, p: unknown) => unknown> = {};
      new Function("window", "location", UMAMI_BEFORE_SEND_SCRIPT)(window, { pathname });
      return window[UMAMI_BEFORE_SEND]!("event", payload);
    };
    expect(run("/studio/new")).toBeNull();
    expect(run("/articles/hello")).toBe(payload);
  });
});
