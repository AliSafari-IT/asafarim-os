/** P2c (AUTH-P2-R01 § 4): the return path after sign-in, and the sign-up display switch. */
import { describe, expect, it, vi } from "vitest";
import { RETURN_PATH_MAX, redirectToSafePath, safeReturnPath } from "../lib/return-path";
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

describe("redirectToSafePath (Auth.js redirect callback)", () => {
  const baseUrl = "https://learn.asafarim.site";
  it("prefixes a safe path with the request's base", () => {
    expect(redirectToSafePath({ url: "/studio", baseUrl })).toBe(`${baseUrl}/studio`);
    expect(redirectToSafePath({ url: "/search?q=x", baseUrl: `${baseUrl}/` })).toBe(`${baseUrl}/search?q=x`);
  });
  it("refuses every absolute URL, a same-origin one included, and every unsafe path", () => {
    for (const url of [
      "https://evil.example/",
      `${baseUrl}/studio`, // Auth.js's default would accept this one
      "//evil.example",
      "/%2F%2Fevil.example",
    ])
      expect(redirectToSafePath({ url, baseUrl }), url).toBe(`${baseUrl}/`);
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
