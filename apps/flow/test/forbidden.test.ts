/**
 * The 403 page is never a dead end (#501): someone without a Flow role can ask for access (Identity's request form,
 * Flow ticked), open another app they have, see their account or sign out; someone refused one part of Flow also
 * gets back to Flow.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const who = { permissions: [] as string[], launcher: true };

vi.mock("@asafarim/locale/next", () => ({ getLocale: async () => "en" }));
vi.mock("@asafarim/locale/react", () => ({ LocaleSelector: () => null }));
vi.mock("@asafarim/theme/react", () => ({ ThemeToggle: () => null }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("../app/actions", () => ({ signOutAction: async () => undefined }));
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: { id: "sub-1", name: "Sam <b>", email: "sam@example.test" } }),
}));
vi.mock("@/lib/platform", () => ({
  getPlatform: () => ({
    access: {
      access: async () => ({ state: "active", roles: [], permissions: who.permissions }),
      launcher: async () => {
        if (!who.launcher) throw new Error("core-api down");
        return [
          { key: "flow", name: "Flow", glyph: "FL", order: 1, href: "https://flow.example.test/" },
          { key: "docs", name: "Docs", glyph: "DO", order: 2, href: "https://docs.example.test/" },
        ];
      },
    },
  }),
}));

async function page() {
  const { default: Forbidden } = await import("../app/forbidden");
  return renderToStaticMarkup(await Forbidden());
}

beforeEach(() => {
  who.permissions = [];
  who.launcher = true;
  process.env.OIDC_ISSUER = "https://id.example.test/";
  delete process.env.ASAFARIM_APP_ID;
});

describe("the no-access page", () => {
  it("without a Flow role: ask for access with Flow ticked, other apps, the account, sign out", async () => {
    const html = await page();
    expect(html).toContain("You don&#x27;t have access to Flow yet");
    expect(html).toContain("Signed in as <strong>Sam &lt;b&gt;</strong>");
    expect(html).toContain('href="https://id.example.test/account?ask=flow#ask"');
    expect(html).toContain(">Ask for access</a>");
    // The apps this person can open, Flow itself left out.
    expect(html).toContain('href="https://docs.example.test/"');
    expect(html).not.toContain('href="https://flow.example.test/"');
    expect(html).toContain('href="https://id.example.test/account"');
    expect(html).toContain(">Sign out</button>");
    expect(html).toContain('<span class="perm">flow.viewer</span>');
    expect(html).not.toContain("Back to Flow");
  });

  it("refused one part of Flow: back to Flow first, then ask for more", async () => {
    who.permissions = ["flow.read"];
    const html = await page();
    expect(html).toContain("This part of Flow isn&#x27;t open to you");
    expect(html).toContain('<a class="button" href="/" data-testid="back-to-flow">Back to Flow</a>');
    expect(html).toContain('class="button secondary" href="https://id.example.test/account?ask=flow#ask"');
    expect(html).not.toContain("flow.viewer");
  });

  it("still offers a way out when the app list can't be loaded, and asks for the configured client", async () => {
    who.launcher = false;
    process.env.ASAFARIM_APP_ID = "flow-qa";
    const html = await page();
    expect(html).not.toContain("Apps you can open");
    expect(html).toContain('href="https://id.example.test/account?ask=flow-qa#ask"');
    expect(html).toContain(">Sign out</button>");
  });
});
