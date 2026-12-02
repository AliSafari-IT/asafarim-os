/**
 * deploy/session-store against a REAL Redis (#448). IDENTITY_TEST_REDIS_URL as CI provides it (under CI a missing
 * variable is a failure). Logical DB 7 for the target, DB 6 as "another DB" that must never be touched.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  RefusedError,
  UsageError,
  connect,
  inventory,
  main,
  parseTarget,
  reset,
  validatePrefix,
} from "./session-store.mjs";

const URL_ = process.env.IDENTITY_TEST_REDIS_URL;
if (process.env.CI && !URL_) throw new Error("IDENTITY_TEST_REDIS_URL must be set in CI");
const withDb = (db) => {
  const u = new URL(URL_);
  u.pathname = `/${db}`;
  return u.href;
};

describe("validation (no Redis needed)", () => {
  it("the target needs redis://, host, port and an explicit numeric DB", () => {
    for (const bad of [
      undefined,
      "",
      "redis://host:6379",
      "redis://host:6379/x",
      "http://host:6379/0",
      "redis://host/0",
    ])
      assert.throws(() => parseTarget(bad), UsageError, String(bad));
    assert.deepEqual(parseTarget("redis://os-session-redis:6379/0"), {
      host: "os-session-redis",
      port: 6379,
      db: 0,
      username: undefined,
      password: undefined,
    });
  });

  it("the prefix must be exactly one allowlisted prefix: no empty, wildcard, partial or unknown prefix", () => {
    const allow = ["central-auth:docs", "central-auth:flow"];
    for (const bad of [
      "",
      undefined,
      "central-auth:*",
      "central-auth:d?cs",
      "central-auth:[d]ocs",
      "central-auth",
      "central-auth:doc",
      "central-auth:docs ",
      "central-auth:notes",
    ])
      assert.throws(() => validatePrefix(bad, allow), UsageError, String(bad));
    assert.equal(validatePrefix("central-auth:docs", allow), "central-auth:docs");
  });

  it("the CLI refuses a prefix outside the production allowlist before connecting", async () => {
    await assert.rejects(
      main(["inventory", "--redis", "redis://127.0.0.1:1/0", "--prefix", "central-auth:notes"]),
      UsageError,
    );
    await assert.rejects(
      main(["reset", "--redis", "redis://127.0.0.1:1", "--prefix", "central-auth:docs"]),
      UsageError,
    );
    await assert.rejects(
      main(["drop", "--redis", "redis://127.0.0.1:1/0", "--prefix", "central-auth:docs"]),
      UsageError,
    );
  });
});

describe("against real Redis", { skip: !URL_ && "IDENTITY_TEST_REDIS_URL not set" }, () => {
  const tag = randomBytes(3).toString("hex");
  const P = `t-${tag}:central-auth:app`;
  const OTHER = `t-${tag}:central-auth:other`;
  const allowlist = [P, OTHER];
  let r; // DB 7
  let r6; // DB 6
  const secretValues = [];

  const s = (id) => `${P}:s:${id}`;
  async function seed() {
    const value = (v) => {
      secretValues.push(v);
      return v;
    };
    // Sessions: 2 current, 1 legacy, 2 invalid piat, 1 no time, 2 malformed.
    await r.call(
      "HSET",
      s("cur1"),
      "rec",
      value(`rec-${tag}-1`),
      "sidh",
      "h1",
      "subh",
      "u1",
      "piat",
      "1700000000",
      "seen",
      "1",
      "exp",
      "9999999999999",
    );
    await r.call(
      "HSET",
      s("cur2"),
      "rec",
      value(`rec-${tag}-2`),
      "sidh",
      "",
      "subh",
      "u2",
      "piat",
      "1700000001",
      "seen",
      "1",
      "exp",
      "9999999999999",
    );
    await r.call(
      "HSET",
      s("leg"),
      "rec",
      value(`rec-${tag}-3`),
      "sidh",
      "h3",
      "subh",
      "u3",
      "iat",
      "1700000000",
      "seen",
      "1",
      "exp",
      "9999999999999",
    );
    await r.call(
      "HSET",
      s("emp"),
      "rec",
      "x",
      "sidh",
      "",
      "subh",
      "u4",
      "piat",
      "",
      "seen",
      "1",
      "exp",
      "9999999999999",
    );
    await r.call(
      "HSET",
      s("abc"),
      "rec",
      "x",
      "sidh",
      "",
      "subh",
      "u5",
      "piat",
      "abc",
      "seen",
      "1",
      "exp",
      "9999999999999",
    );
    await r.call("HSET", s("none"), "rec", "x", "sidh", "", "subh", "u6", "seen", "1", "exp", "9999999999999");
    await r.call("HSET", s("norec"), "sidh", "", "subh", "u7", "piat", "1", "exp", "9999999999999");
    await r.call("SET", s("str"), "not-a-hash");
    await r.call("SET", `${P}:l:lock1`, "token");
    await r.call("SET", `${P}:f:flow1`, "sealed-flow");
    await r.call("SET", `${P}:f:flow2`, "sealed-flow");
    await r.call("SET", `${P}:j:jti1`, "1");
    await r.call("SET", `${P}:m:s:sid1`, "1700000000");
    await r.call("SET", `${P}:m:u:sub1`, "1700000000");
    await r.call("SET", `${OTHER}:s:keep`, "x");
    await r6.call("SET", `${P}:s:otherdb`, "x");
  }
  const count = async (client, pattern) => {
    let n = 0;
    let cursor = "0";
    do {
      const [next, batch] = await client.call("SCAN", cursor, "MATCH", pattern, "COUNT", 500);
      n += batch.length;
      cursor = next;
    } while (cursor !== "0");
    return n;
  };
  const clear = async () => {
    for (const [c, pat] of [
      [r, `t-${tag}:*`],
      [r6, `t-${tag}:*`],
    ]) {
      let cursor = "0";
      do {
        const [next, batch] = await c.call("SCAN", cursor, "MATCH", pat, "COUNT", 500);
        if (batch.length) await c.call("DEL", ...batch);
        cursor = next;
      } while (cursor !== "0");
    }
  };

  before(async () => {
    r = await connect(withDb(7));
    r6 = await connect(withDb(6));
  });
  after(async () => {
    await clear();
    r.close();
    r6.close();
  });

  it("inventory counts every kind and classifies sessions, printing no key or value", async () => {
    await clear();
    await seed();
    const inv = await inventory(r, { prefix: P, allowlist, passes: 2 });
    assert.equal(inv.quiescent, true);
    assert.equal(inv.approximate, false);
    assert.deepEqual(inv.keys, { s: 8, l: 1, f: 2, j: 1, m_sid: 1, m_sub: 1, other: 0 });
    assert.deepEqual(inv.sessions, {
      current_piat: 2,
      legacy_iat_only: 1,
      piat_invalid: 2,
      no_time: 1,
      malformed: 2,
      vanished: 0,
    });
    const { _keys, ...printed } = inv;
    void _keys;
    const text = JSON.stringify(printed);
    for (const v of [...secretValues, ":s:", "cur1", "lock1", "sid1"]) assert.ok(!text.includes(v), `printed ${v}`);
  });

  it("a key that expires or is deleted between SCAN and classification is counted as vanished", async () => {
    await clear();
    await seed();
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        if (a[0] === "TYPE" && a[1] === s("cur1")) await r.call("DEL", s("cur1"));
        return r.call(...a);
      },
    };
    const inv = await inventory(wrapped, { prefix: P, allowlist });
    assert.equal(inv.sessions.vanished, 1);
    assert.equal(inv.sessions.current_piat, 1);
  });

  it("reset is a dry run by default: it reports the plan and deletes nothing", async () => {
    await clear();
    await seed();
    const before = await count(r, `${P}:*`);
    const rep = await reset(r, { prefix: P, allowlist });
    assert.equal(rep.dryRun, true);
    assert.deepEqual(rep.wouldDelete, { s: 8, l: 1, f: 2 });
    assert.deepEqual(rep.kept, { j: 1, m_sid: 1, m_sub: 1, other: 0 });
    assert.equal(await count(r, `${P}:*`), before);
  });

  it("execute needs --confirm with the same prefix", async () => {
    await clear();
    await seed();
    await assert.rejects(reset(r, { prefix: P, allowlist, execute: true }), UsageError);
    await assert.rejects(reset(r, { prefix: P, allowlist, execute: true, confirm: OTHER }), UsageError);
    assert.equal(await count(r, `${P}:s:*`), 8);
  });

  it("execute deletes only that prefix's sessions, locks and flows (bounded batches); markers, replay keys, other prefixes and other DBs stay; a rerun is a no-op", async () => {
    await clear();
    await seed();
    const rep = await reset(r, { prefix: P, allowlist, execute: true, confirm: P, batch: 3 });
    assert.equal(rep.deleted, 11);
    assert.deepEqual(rep.after.keys, { s: 0, l: 0, f: 0, j: 1, m_sid: 1, m_sub: 1, other: 0 });
    assert.equal(await count(r, `${OTHER}:*`), 1);
    assert.equal(await count(r6, `${P}:*`), 1);
    const again = await reset(r, { prefix: P, allowlist, execute: true, confirm: P });
    assert.equal(again.deleted, 0);
  });

  it("refuses to execute when the store is not quiescent (a writer between the two passes) and deletes nothing", async () => {
    await clear();
    await seed();
    let scans = 0;
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        const out = await r.call(...a);
        if (a[0] === "SCAN" && out[0] === "0" && ++scans === 1) await r.call("SET", `${P}:f:newflow`, "x");
        return out;
      },
    };
    await assert.rejects(reset(wrapped, { prefix: P, allowlist, execute: true, confirm: P }), RefusedError);
    assert.equal(await count(r, `${P}:s:*`), 8);
  });

  it("stops at the first failed batch with an exact count; a rerun finishes the job", async () => {
    await clear();
    await seed();
    let unlinks = 0;
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        if (a[0] === "UNLINK" && ++unlinks === 2) throw new Error("simulated failure");
        return r.call(...a);
      },
    };
    await assert.rejects(reset(wrapped, { prefix: P, allowlist, execute: true, confirm: P, batch: 4 }), (err) => {
      assert.equal(err.deleted, 4);
      return true;
    });
    const rest = await reset(r, { prefix: P, allowlist, execute: true, confirm: P });
    assert.equal(rest.deleted, 7);
    assert.equal(rest.after.keys.s + rest.after.keys.l + rest.after.keys.f, 0);
  });

  it("refuses more than --max-delete keys", async () => {
    await clear();
    await seed();
    await assert.rejects(reset(r, { prefix: P, allowlist, execute: true, confirm: P, maxDelete: 5 }), RefusedError);
    assert.equal(await count(r, `${P}:s:*`), 8);
  });
});
