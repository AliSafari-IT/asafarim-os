import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EnvironmentBanner, displayHost, environmentBanner } from "../src/index.tsx";

const app = { appName: "Testora", publicOrigin: "https://qa.testora.cloud" };

describe("environmentBanner", () => {
  it("shows nothing on production: no ASAFARIM_ENVIRONMENT, or production", () => {
    expect(environmentBanner({}, app)).toBeNull();
    expect(environmentBanner({ ASAFARIM_ENVIRONMENT: "production" }, app)).toBeNull();
    expect(environmentBanner({ ASAFARIM_ENVIRONMENT: "  " }, app)).toBeNull();
    expect(environmentBanner({ ASAFARIM_ENVIRONMENT: "dev" }, app)).toBeNull();
  });

  it("shows on QA with the production link", () => {
    expect(
      environmentBanner({ ASAFARIM_ENVIRONMENT: " QA ", ASAFARIM_PRODUCTION_URL: "https://testora.cloud" }, app),
    ).toEqual({ environment: "qa", appName: "Testora", productionUrl: "https://testora.cloud/" });
  });

  it("falls back to the app's own production URL when the env names none", () => {
    expect(
      environmentBanner({ ASAFARIM_ENVIRONMENT: "qa" }, { ...app, productionUrl: "https://testora.cloud" }),
    ).toEqual({ environment: "qa", appName: "Testora", productionUrl: "https://testora.cloud/" });
  });

  it("drops a production URL that isn't https, and still shows", () => {
    for (const bad of ["http://testora.cloud", "javascript:alert(1)", "not a url"]) {
      expect(environmentBanner({ ASAFARIM_ENVIRONMENT: "qa", ASAFARIM_PRODUCTION_URL: bad }, app)).toEqual({
        environment: "qa",
        appName: "Testora",
      });
    }
  });

  it("never labels the live site: production's own origin hides it even with ASAFARIM_ENVIRONMENT=qa", () => {
    expect(
      environmentBanner(
        { ASAFARIM_ENVIRONMENT: "qa", ASAFARIM_PRODUCTION_URL: "https://testora.cloud" },
        { appName: "Testora", publicOrigin: "https://testora.cloud" },
      ),
    ).toBeNull();
  });
});

describe("EnvironmentBanner", () => {
  it("renders the strip, its styles and the link to production", () => {
    const html = renderToStaticMarkup(
      <EnvironmentBanner environment="qa" appName="ASafariM Knowledge" productionUrl="https://asafarim.dev/" />,
    );
    expect(html).toContain('data-testid="env-banner"');
    expect(html).toContain('aria-label="QA environment"');
    expect(html).toContain("This is the QA copy of ASafariM Knowledge.");
    expect(html).toContain('href="https://asafarim.dev/"');
    expect(html).toContain("<strong>asafarim.dev</strong>");
    expect(html).toContain("--asafarim-env-banner-height");
  });

  it("has no link without a production URL", () => {
    const html = renderToStaticMarkup(<EnvironmentBanner environment="staging" appName="Testora" />);
    expect(html).toContain("Staging copy of Testora");
    expect(html).not.toContain("<a ");
  });

  it("displayHost keeps a path but not a bare slash", () => {
    expect(displayHost("https://testora.cloud/")).toBe("testora.cloud");
    expect(displayHost("https://asafarim.dev/learn/")).toBe("asafarim.dev/learn");
  });
});
