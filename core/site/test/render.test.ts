import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isAllowedLink, parseProgress, type Progress } from "../src/progress.ts";
import { APP_LINKS, DESCRIPTION, IDENTITY_ORIGIN, TITLE, escapeHtml, formatDate, renderPage } from "../src/render.ts";

const progress: Progress = parseProgress({
  updated: "2026-10-10",
  repo: "https://github.com/AliSafari-IT/asafarim-os",
  apps: [
    {
      id: "admin",
      name: "Admin",
      group: "os",
      tagline: "Run the OS",
      summary: "Apps & roles.",
      surfaces: [{ kind: "Web app", address: "admin.asafarim.site", status: "staff-only", note: "Admins only." }],
    },
    {
      id: "igs-pharma",
      name: "IGS-Pharma",
      group: "product",
      tagline: "An online pharmacy",
      summary: "A webshop <and> an app.",
      surfaces: [
        {
          kind: "Website",
          address: "igs.asafarim.site",
          href: "https://igs.asafarim.site/en/",
          status: "live",
          note: "The project.",
        },
        {
          kind: "Webshop",
          address: "igs-pharma.be",
          href: "https://igs-pharma.be/",
          status: "early-access",
          note: "Closed.",
        },
        { kind: "Android app", address: "Google Play", status: "testing", note: "Internal testing." },
      ],
    },
  ],
  shipped: [{ id: "P0", title: "Foundations <b>", date: "2026-10-03", summary: "A & B", prs: [1, 12] }],
  screenshots: [{ file: "apps.png", title: "Apps", alt: 'The "Apps" page', caption: "Every app." }],
  roadmap: [{ id: "P6", title: "Observability", summary: "Telemetry." }],
  links: [{ label: "GitHub repository", href: "https://github.com/AliSafari-IT/asafarim-os" }],
});
const imageSizes = new Map([["apps.png", { width: 1280, height: 800 }]]);

describe("renderPage", () => {
  const html = renderPage(progress, { imageSizes });

  it("links the privacy, cookie and terms pages from its footer", () => {
    const footer = html.slice(html.indexOf("<footer>"));
    for (const slug of ["privacy", "cookies", "terms"]) expect(footer).toContain(`<a href="/${slug}">`);
  });

  it("has a title, a meta description, a viewport and a language", () => {
    expect(html).toContain(`<title>${escapeHtml(TITLE)}</title>`);
    expect(html).toContain(`<meta name="description" content="${escapeHtml(DESCRIPTION)}" />`);
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1" />');
    expect(html).toContain('<html lang="en">');
  });

  it("renders the Shipped, Screenshots and Roadmap sections from the progress file", () => {
    for (const id of ["shipped", "screenshots", "roadmap"]) expect(html).toContain(`<section id="${id}"`);
    expect(html).toContain('<a href="https://github.com/AliSafari-IT/asafarim-os/pull/12">#12</a>');
    expect(html).toContain('<time datetime="2026-10-03">3 Oct 2026</time>');
    expect(html).toContain("Observability");
  });

  it("escapes everything it takes from the progress file", () => {
    expect(html).toContain("Foundations &lt;b&gt;");
    expect(html).toContain("A &amp; B");
    expect(html).toContain('alt="The &quot;Apps&quot; page"');
  });

  it("gives every image its alt text and its size", () => {
    expect(html).toMatch(/<img src="\/screenshots\/apps\.png" alt="[^"]+" width="1280" height="800"/);
    for (const img of html.match(/<img [^>]*>/g) ?? []) expect(img).toMatch(/ alt="[^"]+"/);
  });

  it("has its own scripts plus Umami only, and no inline scripts, inline styles or other third-party assets", () => {
    // theme.js runs before paint (no flash of the other theme); session.js after parsing; Umami counts
    // page views, only on asafarim.site itself (data-domains).
    // The JSON-LD block is data, not a script: the CSP does not apply to it and browsers never run it.
    const scripts = html.match(/<script\b[^>]*>/gi)?.filter((tag) => !tag.includes('type="application/ld+json"'));
    expect(scripts).toEqual([
      '<script src="/theme.js">',
      '<script src="/selector.js" defer>',
      '<script src="/session.js" defer>',
      '<script src="https://analytics.asafarim.site/script.js" data-website-id="326c4ac9-76a0-4e3a-ba0f-7c90306b2232" data-domains="asafarim.site" defer>',
    ]);
    expect(html.replace(/<script type="application\/ld\+json">[^<]*<\/script>/, "")).not.toMatch(
      /<script[^>]*>[^<]|\sstyle=|<style|\son[a-z]+=/i,
    );
    for (const [, url] of html.matchAll(/(?:src|href)="(https?:[^"]+)"/g)) {
      expect(url).toMatch(
        /^https:\/\/(github\.com|asafarim\.com|asafarim\.dev|igs-pharma\.be|(?:management\.)?breinhap\.com|((docs|flow|learn|id|breinhap|igs|observatory|analytics)\.)?asafarim\.site)\//,
      );
    }
    // Stylesheets and icon are this origin's own; only the canonical and language links name a full URL.
    expect(html).not.toMatch(/<link rel="(?!canonical"|alternate")[^"]+" [^>]*href="https?:/);
  });

  it("has a share preview and structured data for search engines", () => {
    expect(html).toContain('<meta property="og:url" content="https://asafarim.site/" />');
    expect(html).toContain('<meta property="og:image" content="https://asafarim.site/og.png" />');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
    const json = /<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html)?.[1] ?? "{}";
    const graph = (JSON.parse(json) as { "@graph": { "@type": string }[] })["@graph"];
    expect(graph.map((n) => n["@type"])).toEqual(["Organization", "WebSite"]);
  });

  it("has a top bar with the OS apps, other products and sign-in on allowed hosts", () => {
    const nav = /<nav class="topbar" aria-label="Main">([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
    expect(nav).toContain('id="primary-nav"');
    expect(nav).toContain('class="nav-toggle"');
    expect(nav).toMatch(/<svg class="mark"[^>]*width="38" height="38"/);
    expect(nav).toContain("<summary>Apps");
    expect(nav).toContain("<summary>Products");
    expect(nav).toContain('<a class="nav-card" href="https://docs.asafarim.site/" aria-label="Docs">');
    expect(nav).toContain('<a class="nav-card" href="https://flow.asafarim.site/" aria-label="Flow">');
    expect(nav).toContain('<a class="nav-card" href="https://asafarim.dev/" aria-label="ASafariM Knowledge">');
    expect(nav).toContain(
      '<a class="nav-product-link" href="https://breinhap.asafarim.site/en/" aria-label="Breinhap">',
    );
    expect(nav).toContain('<a class="nav-product-link" href="https://igs.asafarim.site/en/" aria-label="IGS-Pharma">');
    expect(nav).toContain('<a class="nav-link" href="/#shipped">Platform</a>');
    expect(nav).toContain('<a href="https://id.asafarim.site/login" class="btn btn-small">Sign in</a>');
    // session.js swaps the "Sign in" slot for the avatar, asking identity at this origin.
    expect(nav).toContain('<li id="account">');
    expect(html.slice(html.indexOf("<footer>"))).toContain('<a href="https://flow.asafarim.site/">Flow</a>');
    expect(html).toContain('href="https://flow.asafarim.site/">Flow</a>, if your account has access.');
    const script = readFileSync(new URL("../public/session.js", import.meta.url), "utf8");
    expect(script).toContain(`const identity = "${IDENTITY_ORIGIN}";`);
    for (const link of Object.values(APP_LINKS)) expect(isAllowedLink(link.href)).toBe(true);
    expect(html).toMatch(/Request connection/);
  });

  it("puts the light/dark toggle in the top bar and loads the shared theme before its own styles", () => {
    const toggle = '<button type="button" class="os-theme-toggle" data-theme-toggle>T</button>';
    const themed = renderPage(progress, { imageSizes, themeToggle: toggle });
    const nav = /<nav class="topbar" aria-label="Main">([\s\S]*?)<\/nav>/.exec(themed)?.[1] ?? "";
    expect(nav).toContain(`<li class="nav-theme">${toggle}</li>`);
    expect(themed).toMatch(/<div class="os-topbar">\s*<nav class="topbar"/);
    expect(themed.indexOf('href="/theme.css"')).toBeLessThan(themed.indexOf('href="/selector.css"'));
    expect(themed.indexOf('href="/selector.css"')).toBeLessThan(themed.indexOf('href="/styles.css"'));
    expect(html).not.toContain("os-theme-toggle"); // none given, none drawn
  });

  it("links Breinhap's English page from the top bar and the footer", () => {
    const footer = /<footer>([\s\S]*?)<\/footer>/.exec(html)?.[1] ?? "";
    expect(footer).toContain('<a href="https://breinhap.asafarim.site/en/">Breinhap</a>');
  });

  it("links IGS-Pharma's English page from the top bar, the Apps section and the footer", () => {
    expect(html).toMatch(
      /<section id="apps"[\s\S]*?<a href="https:\/\/igs\.asafarim\.site\/en\/">igs\.asafarim\.site<\/a>/,
    );
    const footer = /<footer>([\s\S]*?)<\/footer>/.exec(html)?.[1] ?? "";
    expect(footer).toContain('<a href="https://igs.asafarim.site/en/">IGS-Pharma</a>');
  });

  it("introduces the apps right under the hero, OS apps first, each surface with its status (#312)", () => {
    const main = html.slice(html.indexOf("<main>"));
    expect(main.indexOf('<section id="apps"')).toBeLessThan(main.indexOf('<section id="shipped"'));
    expect(html).not.toContain('<section id="more"');
    const section = /<section id="apps"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    expect(section.indexOf("Built into the OS")).toBeLessThan(section.indexOf("Products built by ASafariM"));
    expect(section).toContain('<li class="app-card app-card-product" id="app-igs-pharma">');
    expect(section).toContain("A webshop &lt;and&gt; an app.");
    expect(section).toContain('<a href="https://igs-pharma.be/">igs-pharma.be</a>');
    expect(section).toContain('<span class="status status-early-access">Early access</span>');
    expect(section).toContain('<span class="status status-testing">Testing</span>');
    // a store build in testing and a staff-only console have no link
    expect(section).toContain('<span class="surface-address">Google Play</span>');
    expect(section).toContain('<span class="surface-address">admin.asafarim.site</span>');
    expect(section).not.toContain('href="https://admin.asafarim.site');
    expect(section).toContain('<span class="status status-staff-only">Staff only</span>');
  });

  it("the launchers point to the Apps section", () => {
    const nav = /<nav class="topbar" aria-label="Main">([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
    expect(nav).toContain('<a href="/#apps">Every app</a>');
    expect(nav).toContain('<a href="/#apps-products">Webshop, Android app and status</a>');
  });

  it("frames the OS as a new base platform, not a migration", () => {
    expect(html).toMatch(/operating system that apps plug into/);
    expect(html).toMatch(/not a migration/);
    expect(html).not.toMatch(/until (its|the) apps migrate|migrating/i);
  });

  it("fails loudly when a listed screenshot has no size (missing file)", () => {
    expect(() => renderPage(progress, { imageSizes: new Map() })).toThrow(/apps\.png/);
  });
});

describe("formatDate", () => {
  it("is locale-free", () => {
    expect(formatDate("2026-01-09")).toBe("9 Jan 2026");
    expect(formatDate("2026-12-31")).toBe("31 Dec 2026");
  });
});
