// The P2d harness's safety rails, without starting anything: it drops and recreates databases and flushes Redis dbs,
// so it must refuse every non-loopback URL, and its identity clients file must carry no secret value.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLoopback, clientsFile, ISSUER, KNOWLEDGE_URL, REDIS_DB } from "./knowledge-identity-e2e.mjs";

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
