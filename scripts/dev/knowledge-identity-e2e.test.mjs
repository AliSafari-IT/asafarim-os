// The P2d harness's safety rails, without starting anything: it drops and recreates databases and flushes Redis dbs,
// so it must refuse every non-loopback URL, and its identity clients file must carry no secret value.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLoopback, clientsFile, ISSUER, KNOWLEDGE_URL, REDIS_DB, TESTORA_URL } from "./knowledge-identity-e2e.mjs";

test("loopback URLs are accepted", () => {
  for (const url of [
    "postgres://postgres:x@127.0.0.1:55440/postgres",
    "postgres://postgres:x@localhost:5432/postgres",
    "redis://[::1]:6379",
    ISSUER,
    KNOWLEDGE_URL,
  ])
    assert.doesNotThrow(() => checkLoopback("url", url), url);
});

test("anything else is refused before it is touched", () => {
  for (const url of [
    "postgres://postgres:x@db.internal:5432/postgres",
    "postgres://postgres:x@10.0.0.5:5432/postgres",
    "redis://redis:6379",
    "redis://127.0.0.1.example.com:6379",
    "https://identity.asafarim.com",
  ])
    assert.throws(() => checkLoopback("url", url), /loopback/, url);
});

test("the clients file names Knowledge's secret by env var and holds no secret value", () => {
  for (const admission of ["public", "restricted"]) {
    const file = clientsFile(admission);
    const knowledge = file.clients.find((c) => c.client_id === "knowledge");
    assert.equal(knowledge.admission, admission);
    assert.equal(knowledge.client_secret_env, "IDENTITY_CLIENT_SECRET_KNOWLEDGE");
    assert.deepEqual(knowledge.redirect_uris, [`${KNOWLEDGE_URL}/api/auth/callback/asafarim`]);
    assert.ok(!/client_secret"\s*:/.test(JSON.stringify(file)));
    const admin = file.clients.find((c) => c.client_id === "core-admin");
    assert.equal(admin.client_secret_env, undefined);
    for (const c of file.clients) for (const u of c.redirect_uris) checkLoopback(c.client_id, u);
  }
});

test("identity and Knowledge use separate Redis dbs, away from the dev stack's db 0", () => {
  assert.notEqual(REDIS_DB.identity, REDIS_DB.knowledge);
  assert.ok(REDIS_DB.identity > 0 && REDIS_DB.knowledge > 0);
});

// AUTH-P2-R13 P1: the normal dev stack's servers can never reach DROP / FLUSH. Static guards on the harness source
// (its main() needs the whole stack) plus the ownership rule applied to the dev servers' real contents; the claim
// and lock behaviour itself is tested on throwaway servers in kie2e-services.test.mjs.
test("the harness has no default to the dev stack's servers and resets nothing before both claims", async () => {
  const { readFileSync } = await import("node:fs");
  const { DEV } = await import("./keys.mjs");
  const source = readFileSync(new URL("./knowledge-identity-e2e.mjs", import.meta.url), "utf8");
  for (const devPort of [String(DEV.postgres.port), new URL(DEV.redisUrl).port])
    assert.ok(!source.includes(devPort), `the harness mentions the dev port ${devPort}`);
  assert.ok(!/DEV\.(postgres|redisUrl)/.test(source), "the harness reads the dev server config");
  const at = (needle) => {
    const i = source.indexOf(needle);
    assert.ok(i > 0, needle);
    return i;
  };
  const claims = Math.max(at("await claimPostgres(adminUrl)"), at("await claimRedis(redisUrl"));
  assert.ok(at("await resetDatabases(adminUrl") > claims, "databases are reset before the claims");
  assert.ok(at("await flushRedisDb(redisUrl") > claims, "Redis is flushed before the claims");
  // Without KIE2E_ADMIN_URL / KIE2E_REDIS_URL the harness starts its own servers.
  assert.match(source, /process\.env\.KIE2E_ADMIN_URL\)[\s\S]*?startOwnPostgres\(\)/);
  assert.match(source, /process\.env\.KIE2E_REDIS_URL\)[\s\S]*?startOwnRedis\(\)/);
});

test("a dev-stack-shaped Postgres (its app_knowledge, core, accounts) is refused by the ownership rule", async () => {
  const { decidePostgres } = await import("./kie2e-services.mjs");
  const verdict = decidePostgres(["postgres", "template0", "template1", "core", "os_accounts", "app_knowledge"]);
  assert.equal(verdict.decision, "refuse");
});

test("P5 (#463): Testora's client only when asked for, confidential by env var, with its back-channel route", () => {
  assert.equal(
    clientsFile("public").clients.some((c) => c.client_id === "testora"),
    false,
  );
  const file = clientsFile("public", { testora: true });
  const testora = file.clients.find((c) => c.client_id === "testora");
  assert.equal(testora.client_secret_env, "IDENTITY_CLIENT_SECRET_TESTORA");
  assert.deepEqual(testora.redirect_uris, [`${TESTORA_URL}/api/auth/callback/asafarim`]);
  assert.equal(testora.backchannel_logout_uri, `${TESTORA_URL}/api/auth/backchannel-logout`);
  assert.ok(!/client_secret"\s*:/.test(JSON.stringify(file)));
  for (const u of [...testora.redirect_uris, testora.backchannel_logout_uri]) checkLoopback("testora", u);
  // Its sessions are in their own Redis db, apart from identity's and Knowledge's.
  assert.equal(new Set([REDIS_DB.identity, REDIS_DB.knowledge, REDIS_DB.testora]).size, 3);
});
