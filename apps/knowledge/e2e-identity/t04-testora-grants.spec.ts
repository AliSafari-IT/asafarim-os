/**
 * P3b T4 (asafarim-os#339): Testora's OWN role grants against the real identity and Testora's real production server.
 * Requires a Testora build that contains P3b PR A (asafarim-platform, Testora ≥ 1.3.0); selected only in phase 3
 * (@two-app), synthetic people only.
 *
 *   - a fresh account has no Testora role; a tester-only write is refused;
 *   - the owner-run bootstrap (Testora's CLI on its own database) + redemption in a live session → superadmin;
 *   - an invite redeemed by a second account → its tester write is accepted within the 60 s authorization bound;
 *   - revoking that grant → refused again within the same bound;
 *   - the identity admin (`identity.admin` claim) has no Testora role.
 *
 * Evidence is pass/fail plus measured delays; no subject, code or e-mail address is logged.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { closePools, enterEmailAndCode, ISSUER, person } from "./harness";

const BOUND_MS = 60_000;
const MARGIN_MS = 6_000;

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: T4 runs in phase 3 with KIE2E_TESTORA_DIR`);
  return v;
}
const testoraUrl = () => env("KIE2E_TESTORA_URL");

test.afterAll(closePools);

async function signInAtTestora(page: Page, email: string) {
  await page.goto(`${testoraUrl()}/sign-in?callbackUrl=%2F`);
  await page.waitForURL((u) => u.href.startsWith(`${ISSUER()}/login`) || u.origin === testoraUrl(), {
    timeout: 30_000,
  });
  if (page.url().startsWith(`${ISSUER()}/login`)) await enterEmailAndCode(page, email);
  await page.waitForURL((u) => u.origin === testoraUrl() && !u.pathname.startsWith("/api/auth"), { timeout: 30_000 });
}

async function newPerson(browser: Browser, email: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signInAtTestora(page, email);
  return { context, page };
}

const roles = async (page: Page) =>
  ((await (await page.request.get(`${testoraUrl()}/api/auth/session`)).json()) as { user?: { roles?: string[] } })?.user
    ?.roles ?? [];

/** A tester-only write: 403 without the role; with it the guard passes and the empty body is refused later (4xx ≠ 403). */
const runStatus = async (page: Page) =>
  (
    await page.request.post(`${testoraUrl()}/api/run`, { data: {}, headers: { "content-type": "application/json" } })
  ).status();

const access = (page: Page, method: "POST" | "DELETE", route: string, data: unknown = {}) =>
  page.request.fetch(`${testoraUrl()}${route}`, { method, data, headers: { "content-type": "application/json" } });

/** Polls until `ok()` holds; returns the delay. Fails past the 60 s bound plus margin. */
async function within(ok: () => Promise<boolean>, what: string): Promise<number> {
  const started = Date.now();
  await expect.poll(ok, { timeout: BOUND_MS + MARGIN_MS, intervals: [2_000], message: what }).toBe(true);
  return Date.now() - started;
}

function bootstrapCode(): string {
  const appDir = path.join(env("KIE2E_TESTORA_DIR"), "apps/testora");
  const out = spawnSync(path.join(appDir, "node_modules/.bin/tsx"), ["src/access/cli.ts", "bootstrap"], {
    cwd: appDir,
    env: { ...process.env, TESTORA_DATABASE_URL: env("KIE2E_TESTORA_DATABASE_URL") },
    encoding: "utf8",
  });
  expect(out.status, "access:bootstrap").toBe(0);
  const code = out.stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^[A-Za-z0-9_-]{43}$/.test(l));
  expect(code, "bootstrap code printed").toBeTruthy();
  return code!;
}

test("T4 @two-app Testora-owned grants: bootstrap, invite → tester within 60 s, revoke → refused within 60 s; identity.admin is no Testora role", async ({
  browser,
}) => {
  test.setTimeout(300_000);

  // A fresh account: signed in, no Testora role, tester write refused.
  const owner = await newPerson(browser, person("t4-owner"));
  expect(await roles(owner.page)).toEqual([]);
  expect(await runStatus(owner.page)).toBe(403);

  // Owner-run bootstrap: code from the CLI, redeemed in the owner's live session.
  const bootstrap = await access(owner.page, "POST", "/api/access/bootstrap", { code: bootstrapCode() });
  expect(bootstrap.status()).toBe(200);
  const tBootstrap = await within(
    async () => (await roles(owner.page)).includes("superadmin"),
    "owner becomes superadmin",
  );
  // A second bootstrap is refused now that an admin exists.
  expect((await access(owner.page, "POST", "/api/access/bootstrap", { code: "x".repeat(43) })).status()).toBe(409);

  // Invite → a second account redeems it → its tester write is accepted within the bound.
  const created = await access(owner.page, "POST", "/api/access/invites", { role: "tester", label: "t4 tester" });
  expect(created.status()).toBe(200);
  const { code } = (await created.json()) as { code: string };
  const tester = await newPerson(browser, person("t4-tester"));
  expect(await runStatus(tester.page)).toBe(403);
  expect((await access(tester.page, "POST", "/api/access/invites/redeem", { code })).status()).toBe(200);
  const tGrant = await within(async () => (await runStatus(tester.page)) !== 403, "tester write accepted");
  // Single use.
  const third = await newPerson(browser, person("t4-third"));
  expect((await access(third.page, "POST", "/api/access/invites/redeem", { code })).status()).toBe(400);

  // Revoke → refused again within the bound.
  const overview = (await (await owner.page.request.get(`${testoraUrl()}/api/access`)).json()) as {
    grants: { id: string; role: string; label: string | null; revokedAt: string | null }[];
  };
  const grant = overview.grants.find((g) => g.label === "t4 tester" && !g.revokedAt);
  expect(grant).toBeTruthy();
  expect(
    (await access(owner.page, "DELETE", `/api/access/grants/${grant!.id}`, { reason: "role_change" })).status(),
  ).toBe(200);
  const tRevoke = await within(async () => (await runStatus(tester.page)) === 403, "tester write refused again");

  // The identity admin: `identity.admin` at identity, nothing at Testora.
  const idAdmin = await newPerson(browser, env("KIE2E_ADMIN_EMAIL"));
  expect(await roles(idAdmin.page)).toEqual([]);
  expect(await runStatus(idAdmin.page)).toBe(403);
  expect((await access(idAdmin.page, "POST", "/api/access/invites", { role: "tester", label: "x" })).status()).toBe(
    403,
  );

  console.log(
    JSON.stringify({ evidence: "T4", bootstrapMs: tBootstrap, grantMs: tGrant, revokeMs: tRevoke, boundMs: BOUND_MS }),
  );
  for (const p of [owner, tester, third, idAdmin]) await p.context.close();
});
