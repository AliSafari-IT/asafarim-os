// AUTH-P2-R13 P1: the P2d harness drops databases and flushes Redis dbs, so it must never use a server it does not
// own, and two runs must never share one. These regressions use ONLY servers this test starts itself (throwaway
// Postgres and Redis on free ports, removed afterwards): nothing outside them is read or written.
//
// Without the binaries the integration tests are skipped, except where KIE2E_REQUIRE_SERVICES=1 (CI's
// knowledge-identity-e2e job), which makes their absence a failure.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import {
  checkPortsFree,
  claimPostgres,
  claimRedis,
  decidePostgres,
  decideRedis,
  freePort,
  parseKeyspace,
  PG_MARKER,
  REDIS_MARKER,
  redisCommands,
  startOwnPostgres,
  startOwnRedis,
} from "./kie2e-services.mjs";

describe("ownership decisions", () => {
  test("Postgres: only system databases is claimable, the marker is owned, anything else is refused", () => {
    assert.equal(decidePostgres(["postgres", "template0", "template1"]).decision, "claim");
    assert.equal(decidePostgres(["postgres", "template0", "template1", PG_MARKER, "kie2e_core"]).decision, "owned");
    // The dev stack's server: its app_knowledge (the very name core-api gives the harness's database) is refused.
    const dev = decidePostgres(["postgres", "template0", "template1", "app_knowledge", "core"]);
    assert.equal(dev.decision, "refuse");
    assert.match(dev.reason, /app_knowledge, core/);
  });

  test("Redis: no keys anywhere is claimable, the marker is owned, any key elsewhere is refused", () => {
    assert.equal(decideRedis({}, false).decision, "claim");
    assert.equal(decideRedis({ db0: 0 }, false).decision, "claim");
    assert.equal(decideRedis({ db0: 9, db12: 4 }, true).decision, "owned");
    const dev = decideRedis({ db0: 2, db3: 5 }, false);
    assert.equal(dev.decision, "refuse");
    assert.match(dev.reason, /db0 has 2 keys, db3 has 5 keys/);
  });

  test("INFO keyspace is parsed per db", () => {
    assert.deepEqual(parseKeyspace("# Keyspace\r\ndb0:keys=3,expires=0,avg_ttl=0\r\ndb12:keys=7,expires=1\r\n"), {
      db0: 3,
      db12: 7,
    });
    assert.deepEqual(parseKeyspace("# Keyspace\r\n"), {});
  });
});

const required = process.env.KIE2E_REQUIRE_SERVICES === "1";

async function own(start) {
  try {
    return await start();
  } catch (e) {
    if (required) throw e;
    return { skip: e.message };
  }
}

describe("Postgres claim and lock (a throwaway server of the test's own)", () => {
  let server;
  before(async () => {
    server = await own(startOwnPostgres);
  });
  after(async () => server?.stop?.());

  test("an empty server is claimed with the marker; a second run is refused while the first holds it", async (t) => {
    if (server.skip) return t.skip(server.skip);
    const releaseFirst = await claimPostgres(server.url);
    const c = new pg.Client({ connectionString: server.url });
    await c.connect();
    try {
      const { rows } = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [PG_MARKER]);
      assert.equal(rows.length, 1);
      await assert.rejects(claimPostgres(server.url), /another harness run holds this Postgres server/);
      await releaseFirst();
      // Released: the next run finds its marker and may use the server again.
      const releaseSecond = await claimPostgres(server.url);
      await releaseSecond();
    } finally {
      await c.end();
    }
  });

  test("a server holding someone else's database is refused, and that database is left as it was", async (t) => {
    if (server.skip) return t.skip(server.skip);
    // A second throwaway server, made to look like the dev stack's: a foreign app_knowledge with a row, no marker.
    const other = await startOwnPostgres();
    try {
      const admin = new pg.Client({ connectionString: other.url });
      await admin.connect();
      await admin.query("CREATE DATABASE app_knowledge");
      await admin.end();
      const appUrl = other.url.replace(/\/postgres$/, "/app_knowledge");
      const app = new pg.Client({ connectionString: appUrl });
      await app.connect();
      await app.query("CREATE TABLE precious (v text); INSERT INTO precious VALUES ('keep me')");
      await app.end();

      await assert.rejects(claimPostgres(other.url), /not the harness's: it holds app_knowledge/);

      const check = new pg.Client({ connectionString: appUrl });
      await check.connect();
      assert.deepEqual((await check.query("SELECT v FROM precious")).rows, [{ v: "keep me" }]);
      await check.end();
      const a2 = new pg.Client({ connectionString: other.url });
      await a2.connect();
      assert.equal((await a2.query("SELECT 1 FROM pg_database WHERE datname = $1", [PG_MARKER])).rows.length, 0);
      await a2.end();
    } finally {
      await other.stop();
    }
  });
});

describe("Redis claim and lock (a throwaway server of the test's own)", () => {
  let server;
  before(async () => {
    server = await own(startOwnRedis);
  });
  after(async () => server?.stop?.());

  test("an empty server is claimed; a second run is refused while the first holds it; release frees it", async (t) => {
    if (server.skip) return t.skip(server.skip);
    const releaseFirst = await claimRedis(server.url, "run-one");
    assert.deepEqual(await redisCommands(server.url, [["EXISTS", REDIS_MARKER]]), [1]);
    await assert.rejects(claimRedis(server.url, "run-two"), /another harness run \(run-one\) holds this Redis server/);
    await releaseFirst();
    const releaseSecond = await claimRedis(server.url, "run-two");
    await releaseSecond();
  });

  test("a server holding someone else's keys is refused, and the keys are left as they were", async (t) => {
    if (server.skip) return t.skip(server.skip);
    const other = await startOwnRedis();
    try {
      await redisCommands(other.url, [
        ["SELECT", "3"],
        ["SET", "central-auth:knowledge:s:dev", "a dev session"],
      ]);
      await assert.rejects(claimRedis(other.url, "run"), /not the harness's: db3 has 1 keys/);
      const [, value, marker] = await redisCommands(other.url, [
        ["SELECT", "3"],
        ["GET", "central-auth:knowledge:s:dev"],
        ["EXISTS", REDIS_MARKER],
      ]);
      assert.equal(value, "a dev session");
      assert.equal(marker, 0);
    } finally {
      await other.stop();
    }
  });
});

test("a fixed port already in use (another run, a dev server) refuses the start", async () => {
  const port = await freePort();
  const holder = createServer();
  await new Promise((r) => holder.listen(port, "127.0.0.1", r));
  try {
    await assert.rejects(checkPortsFree({ identity: port }), new RegExp(`port ${port} \\(identity\\) is in use`));
  } finally {
    await new Promise((r) => holder.close(r));
  }
  await checkPortsFree({ identity: port });
});
