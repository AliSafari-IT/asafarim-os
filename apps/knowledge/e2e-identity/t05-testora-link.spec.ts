/**
 * P3b T5 (asafarim-os#339): Testora's legacy-account link through Hub's REAL production server, against the real
 * identity and Testora. Selected only in phase 3b (@hub-link), which runs only with KIE2E_HUB_DIR. Synthetic people
 * only: a Hub-era platform account made by the harness owns a seeded run (status `created`, so no runner picks it up) in Testora's own database.
 *
 *   - before linking, the Testora account (a tester) can't cancel the legacy run (not its owner);
 *   - link: Testora → Hub sign-in with the legacy account → consent → back; now the cancel succeeds;
 *   - the same callback (code + state) replayed is refused and links nothing;
 *   - a second Testora account can't link the same legacy id;
 *   - unlink → the next legacy run can't be cancelled by that account any more.
 *
 * Fixture note: the tester role is written straight into the harness's throwaway Testora database (an `access_grants`
 * row), because T4 already proves bootstrap and invites end to end; T5 is about the link. Evidence: pass/fail only.
 */
import { expect, test, type Browser, type Page } from "@playwright/test";
import pg from "pg";
import { enterEmailAndCode, ISSUER, person, subjectOf } from "./harness";

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: T5 runs in phase 3b with KIE2E_HUB_DIR`);
  return v;
}
const testora = () => env("KIE2E_TESTORA_URL");
const hub = () => env("KIE2E_HUB_URL");

let pool: pg.Pool | undefined;
const testoraDb = () => (pool ??= new pg.Pool({ connectionString: env("KIE2E_TESTORA_DATABASE_URL"), max: 2 }));
test.afterAll(async () => pool?.end());

async function seedLegacyRun(id: string) {
  await testoraDb().query(
    `INSERT INTO runs (id, owner_id, owner_name, status) VALUES ($1, $2, 'KIE2E legacy', 'created')`,
    [id, env("KIE2E_LEGACY_ID")],
  );
}

async function makeTester(sub: string) {
  await testoraDb().query(
    `INSERT INTO access_grants (iss, sub, role, via, label) VALUES ($1, $2, 'tester', 'invite', 't5 fixture')`,
    [ISSUER(), sub],
  );
}

async function signInAtTestora(page: Page, email: string) {
  await page.goto(`${testora()}/sign-in?callbackUrl=%2F`);
  await page.waitForURL((u) => u.href.startsWith(`${ISSUER()}/login`) || u.origin === testora(), { timeout: 30_000 });
  if (page.url().startsWith(`${ISSUER()}/login`)) await enterEmailAndCode(page, email);
  await page.waitForURL((u) => u.origin === testora() && !u.pathname.startsWith("/api/auth"), { timeout: 30_000 });
}

async function testoraTester(browser: Browser, label: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const email = person(label);
  await signInAtTestora(page, email);
  const sub = await subjectOf(email);
  expect(sub).toBeTruthy();
  await makeTester(sub!);
  // The role arrives at the session's next authorization refresh (≤ 60 s).
  await expect
    .poll(
      async () => (await page.request.get(`${testora()}/api/auth/session`).then((r) => r.json()))?.user?.roles ?? [],
      {
        timeout: 70_000,
        intervals: [2_000],
      },
    )
    .toContain("tester");
  return { context, page };
}

const cancel = async (page: Page, runId: string) =>
  (await page.request.delete(`${testora()}/api/run/${runId}`)).status();

/**
 * Start the link at Testora, sign in at Hub with the legacy account (if Hub asks), consent. Returns where the browser
 * ended up and the callback URL Hub sent it to (code + state), for the replay check.
 */
async function linkThroughHub(page: Page): Promise<{ outcome: string | null; callback: string }> {
  const started = await page.request.post(`${testora()}/api/access/link/start`, {
    data: {},
    headers: { "content-type": "application/json" },
  });
  expect(started.status()).toBe(200);
  const { url } = (await started.json()) as { url: string };
  expect(new URL(url).origin).toBe(hub());
  let callback = "";
  page.on("request", (r) => {
    if (r.url().startsWith(`${testora()}/settings/account/link/callback`)) callback ||= r.url();
  });
  await page.goto(url);
  if (new URL(page.url()).pathname === "/sign-in") {
    await page
      .getByLabel(/email|username/i)
      .first()
      .fill(env("KIE2E_LEGACY_EMAIL"));
    await page.locator('input[type="password"]').first().fill(env("KIE2E_LEGACY_PASSWORD"));
    await page.locator('form button[type="submit"]').first().click();
    await page.waitForURL((u) => u.pathname === "/link/authorize", { timeout: 30_000 });
  }
  const allow = page.getByTestId("link-allow");
  await expect(allow).toBeEnabled({ timeout: 15_000 });
  await allow.click();
  await page.waitForURL((u) => u.origin === testora() && u.pathname === "/settings/account", { timeout: 30_000 });
  return { outcome: new URL(page.url()).searchParams.get("link"), callback };
}

test("T5 @hub-link legacy link through Hub: cancel a Hub-era run after linking, replay refused, one account per legacy id, unlink revokes", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  await seedLegacyRun("kie2e-t5-run-1");

  const a = await testoraTester(browser, "t5-a");
  expect(await cancel(a.page, "kie2e-t5-run-1")).toBe(403); // a tester, but not the run's owner

  const linked = await linkThroughHub(a.page);
  expect(linked.outcome).toBe("done");
  expect(linked.callback).toContain("code=");
  expect(await cancel(a.page, "kie2e-t5-run-1")).toBe(200); // the Hub-era run is now theirs (read time, no rewrite)
  const row = await testoraDb().query("SELECT owner_id FROM runs WHERE id = 'kie2e-t5-run-1'");
  expect(row.rows[0].owner_id).toBe(env("KIE2E_LEGACY_ID"));

  // Replaying the exact callback (same code + state): refused, nothing new linked.
  await a.page.goto(linked.callback);
  await a.page.waitForURL((u) => u.pathname === "/settings/account", { timeout: 15_000 });
  expect(new URL(a.page.url()).searchParams.get("link")).toBe("failed");
  const links = await testoraDb().query("SELECT count(*)::int AS n FROM legacy_links WHERE revoked_at IS NULL");
  expect(links.rows[0].n).toBe(1);

  // A second account can't take the same legacy id.
  const b = await testoraTester(browser, "t5-b");
  const second = await linkThroughHub(b.page);
  expect(second.outcome).toBe("refused");
  await seedLegacyRun("kie2e-t5-run-2");
  expect(await cancel(b.page, "kie2e-t5-run-2")).toBe(403);

  // Unlink: the next legacy run is no longer A's.
  const unlink = await a.page.request.delete(`${testora()}/api/access/link`, {
    data: {},
    headers: { "content-type": "application/json" },
  });
  expect(unlink.status()).toBe(200);
  expect(await cancel(a.page, "kie2e-t5-run-2")).toBe(403);

  await a.context.close();
  await b.context.close();
});
