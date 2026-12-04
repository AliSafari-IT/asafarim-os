/** P2c (AUTH-P2-R01 § 4): the return path after sign-in, and the sign-up display switch. */
import { describe, expect, it, vi } from "vitest";
import { RETURN_PATH_MAX, redirectWithin, safeReturnPath, signInReturnPath } from "../lib/return-path";
import { signInOrigins } from "../lib/site";
import { signInLabel, signupLinkEnabled } from "../lib/signup";

describe("safeReturnPath", () => {
  it("keeps a path on this site, with its query and fragment", () => {
    for (const ok of [
      "/",
      "/studio",
      "/courses/intro-to-sql/assessment",
      "/search?q=sql&page=2",
      "/articles/a-b#comments",
      "/a%20b", // an encoded space is not a separator
    ])
      expect(safeReturnPath(ok), ok).toBe(ok);
  });

  it("refuses another origin, a scheme, and anything one decode or normalisation could turn into one", () => {
    for (const bad of [
      "",
      "studio",
      "//evil.example",
      "///evil.example",
      "/\\evil.example",
      "/a\\b",
      "/%2F%2Fevil.example", // a local path to us; `//evil.example` one decode later
      "/%2f%2fevil.example",
      "/%5Cevil.example",
      "/%252F%252Fevil.example", // double-encoded
      "https://evil.example/",
      "http:/evil.example",
      "javascript:alert(1)",
      " /studio",
      "/studio x",
      "/studio\tx",
      "/studio\nLocation: https://evil.example",
      "/studio\u0000",
      "/studio\u007f",
      "/studio\u0085",
      "/a/../b", // normalised by the parser: not in its final form
      "/./studio",
      `/${"a".repeat(RETURN_PATH_MAX)}`,
    ])
      expect(safeReturnPath(bad), JSON.stringify(bad)).toBe("/");
  });

  it("refuses non-strings and uses the given fallback", () => {
    for (const v of [undefined, null, 1, {}, ["/studio"]]) expect(safeReturnPath(v)).toBe("/");
    expect(safeReturnPath("//evil", "/studio")).toBe("/studio");
  });
});

describe("redirectWithin (Auth.js redirect callback)", () => {
  const origin = "https://learn.asafarim.site";
  const redirect = redirectWithin([origin]);
  // What a request says its base is: with trustHost, the Host / X-Forwarded-Host headers. Never used for the answer.
  const forgedBase = "https://evil.example";

  it("answers a safe path on the trusted origin, whatever other base the request claims", () => {
    for (const baseUrl of [origin, `${origin}/`, forgedBase, "http://localhost:4141"]) {
      expect(redirect({ url: "/studio", baseUrl }), baseUrl).toBe(`${origin}/studio`);
      expect(redirect({ url: "/search?q=x#r", baseUrl }), baseUrl).toBe(`${origin}/search?q=x#r`);
    }
  });

  it("R06 F1: keeps the return path through Auth.js's second call with its own stored absolute result", () => {
    // Auth.js: callbackUrl = redirect(paramValue) → stored in the callback-url cookie → redirect(cookieValue) later.
    for (const path of ["/studio", "/courses/intro-to-sql/assessment?attempt=2#q3", "/"]) {
      const stored = redirect({ url: path, baseUrl: forgedBase });
      expect(stored).toBe(`${origin}${path}`);
      expect(redirect({ url: stored, baseUrl: forgedBase }), path).toBe(stored);
      expect(redirect({ url: stored, baseUrl: origin }), path).toBe(stored);
    }
  });

  it("refuses every other origin and any unsafe path behind the trusted one", () => {
    for (const url of [
      "https://evil.example/studio",
      `${forgedBase}/studio`, // the request's own claimed base: Auth.js's default would accept it
      "http://learn.asafarim.site/studio", // another scheme
      "https://learn.asafarim.site:8443/studio", // another port
      "https://LEARN.asafarim.site/studio", // not the exact form we issue
      "https://learn.asafarim.site.evil.example/studio",
      "https://learn.asafarim.site@evil.example/studio",
      "https://learn.asafarim.site", // no path at all: not something we issued
      `${origin}//evil.example`,
      `${origin}/\\evil.example`,
      `${origin}/%2F%2Fevil.example`,
      `${origin}/a/../b`,
      "//evil.example",
      "/%2F%2Fevil.example",
    ])
      expect(redirect({ url, baseUrl: origin }), url).toBe(`${origin}/`);
  });

  it("binds to the origin of what it is given, and refuses a non-http(s) one", () => {
    expect(redirectWithin(["http://localhost:4140/ignored"])({ url: "/x", baseUrl: forgedBase })).toBe(
      "http://localhost:4140/x",
    );
    expect(() => redirectWithin(["data:text/plain,x"])).toThrow();
    expect(() => redirectWithin([])).toThrow();
  });
});

describe("redirectWithin with several trusted origins (R07: Auth.js's redirect_uri follows the request)", () => {
  const direct = "http://localhost:4140";
  const gateway = "http://knowledge.localhost:8080";
  const redirect = redirectWithin([direct, gateway]);

  it("stays on the request's origin when it is a trusted one, where Auth.js set the session cookie", () => {
    expect(redirect({ url: "/studio?draft=1#edit", baseUrl: direct })).toBe(`${direct}/studio?draft=1#edit`);
    expect(redirect({ url: "/studio?draft=1#edit", baseUrl: gateway })).toBe(`${gateway}/studio?draft=1#edit`);
    // and its own stored value round-trips on each
    for (const base of [direct, gateway]) {
      const stored = redirect({ url: "/courses/x/assessment?attempt=2", baseUrl: base });
      expect(redirect({ url: stored, baseUrl: base })).toBe(stored);
    }
  });

  it("any other base gets the canonical origin, never its own", () => {
    for (const baseUrl of ["https://evil.example", "http://localhost:4141", "http://knowledge.localhost:8081", "x"])
      expect(redirect({ url: "/studio", baseUrl }), baseUrl).toBe(`${direct}/studio`);
  });

  it("takes the path of a URL on any trusted origin, and answers on the request's", () => {
    expect(redirect({ url: `${gateway}/studio`, baseUrl: direct })).toBe(`${direct}/studio`);
    expect(redirect({ url: "http://localhost:4141/studio", baseUrl: direct })).toBe(`${direct}/`);
  });
});

describe("signInReturnPath (/auth/sign-in's callbackUrl)", () => {
  const origins = ["https://learn.asafarim.site", "http://localhost:4340"];
  it("keeps a safe path, bare or on exactly a trusted origin", () => {
    expect(signInReturnPath("/studio/courses?x=1", origins)).toBe("/studio/courses?x=1");
    expect(signInReturnPath("https://learn.asafarim.site/studio", origins)).toBe("/studio");
    expect(signInReturnPath("http://localhost:4340/articles/a#b", origins)).toBe("/articles/a#b");
  });
  it("anything else is the home page", () => {
    for (const bad of [
      undefined,
      ["/studio"],
      "",
      "https://evil.example/studio",
      "https://learn.asafarim.site.evil.example/studio",
      "https://learn.asafarim.site//evil.example",
      "https://LEARN.asafarim.site/studio",
      "http://localhost:43400/studio",
      "//evil.example",
      "/%2F%2Fevil.example",
      "javascript:alert(1)",
    ])
      expect(signInReturnPath(bad, origins), String(bad)).toBe("/");
  });
});

describe("signInOrigins (lib/site.ts)", () => {
  it("is the public origin, plus the dev-only extras outside a production build", () => {
    expect(signInOrigins({})).toEqual(["https://learn.asafarim.site"]);
    expect(signInOrigins({ KNOWLEDGE_PUBLIC_ORIGIN: "https://learn.qa.asafarim.site" })).toEqual([
      "https://learn.qa.asafarim.site",
    ]);
    const dev = {
      NODE_ENV: "development",
      KNOWLEDGE_PUBLIC_ORIGIN: "http://localhost:4140",
      KNOWLEDGE_DEV_SIGNIN_ORIGINS: " http://knowledge.localhost:8080/ , not a url, ftp://x, http://localhost:4140",
    };
    expect(signInOrigins(dev)).toEqual(["http://localhost:4140", "http://knowledge.localhost:8080"]);
  });
  it("ignores the dev extras in a production build", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      signInOrigins({ NODE_ENV: "production", KNOWLEDGE_DEV_SIGNIN_ORIGINS: "http://knowledge.localhost:8080" }),
    ).toEqual(["https://learn.asafarim.site"]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("KNOWLEDGE_SIGNUP_LINK", () => {
  it("is off unless exactly `on`; any other value is reported once and treated as off", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(signupLinkEnabled({})).toBe(false);
    expect(signupLinkEnabled({ KNOWLEDGE_SIGNUP_LINK: "" })).toBe(false);
    expect(signupLinkEnabled({ KNOWLEDGE_SIGNUP_LINK: "off" })).toBe(false);
    expect(signupLinkEnabled({ KNOWLEDGE_SIGNUP_LINK: "on" })).toBe(true);
    for (const v of ["ON", "true", "1", "yes", " on"])
      expect(signupLinkEnabled({ KNOWLEDGE_SIGNUP_LINK: v }), v).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
  it("only changes the words: truthful about both outcomes when on", () => {
    expect(signInLabel({})).toBe("Sign in");
    expect(signInLabel({ KNOWLEDGE_SIGNUP_LINK: "on" })).toBe("Sign in or create an account");
  });
});
