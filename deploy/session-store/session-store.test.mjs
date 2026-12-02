/**
 * deploy/session-store against a REAL Redis (#448). IDENTITY_TEST_REDIS_URL as CI provides it (under CI a missing
 * variable is a failure). Logical DB 7 for the target, DB 6 as "another DB" that must never be touched.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  IncompleteResetError,
  MAX_DELETE_LIMIT,
  RefusedError,
  UsageError,
  assertLockHeld,
  connect,
  inventory,
  main,
  parseTarget,
  reset,
  validateCount,
  validatePrefix,
} from "./session-store.mjs";

/** A lock file, and a helper that holds it from a separate process (as the operator's critical-section shell would). */
const lockDir = mkdtempSync(path.join(tmpdir(), "session-store-lock-"));
const LOCK = path.join(lockDir, ".vps-deploy.lock");
writeFileSync(LOCK, "");
async function holdLock() {
  // Its own process group: flock hands the lock to `sleep`, so the whole group must go to release it.
  const child = spawn("flock", [LOCK, "sleep", "60"], { stdio: "ignore", detached: true });
  const release = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 200 && spawnSync("flock", ["-n", LOCK, "true"]).status !== 0; i++) spawnSync("sleep", ["0.02"]);
  };
  for (let i = 0; i < 100; i++) {
    if (spawnSync("flock", ["-n", LOCK, "true"]).status === 1) return release;
    await new Promise((r) => setTimeout(r, 20));
  }
  release();
  throw new Error("could not hold the test lock");
}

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

  it("limits are positive safe integers in range: malformed, empty, zero, negative, fractional, NaN and Infinity are refused", () => {
    for (const bad of ["typo", "", "0", "-1", "1.5", "1e3", " 5", NaN, Infinity, 0, -3, 2.5, MAX_DELETE_LIMIT + 1])
      assert.throws(() => validateCount("--max-delete", bad, MAX_DELETE_LIMIT), UsageError, String(bad));
    assert.equal(validateCount("--max-delete", "250", MAX_DELETE_LIMIT), 250);
    assert.equal(validateCount("--max-delete", 7, MAX_DELETE_LIMIT), 7);
  });

  it("the CLI refuses a malformed --max-delete / --batch before connecting (the port is closed: a connection would error)", async () => {
    for (const [flag, v] of [
      ["--max-delete", "typo"],
      ["--max-delete", "Infinity"],
      ["--max-delete", "0"],
      ["--batch", "x"],
    ])
      await assert.rejects(
        main(["reset", "--redis", "redis://127.0.0.1:1/0", "--prefix", "central-auth:docs", flag, v]),
        UsageError,
        `${flag} ${v}`,
      );
  });

  it("the deploy lock check: a free lock is refused; a lock held by another process passes; a missing file is refused", async () => {
    assert.throws(() => assertLockHeld(LOCK), RefusedError);
    assert.throws(() => assertLockHeld(path.join(lockDir, "missing.lock")), RefusedError);
    assert.throws(() => assertLockHeld(undefined), UsageError);
    const release = await holdLock();
    try {
      assertLockHeld(LOCK);
    } finally {
      release();
    }
  });

  it("why a probe is not a hold: `flock -n LOCK true` releases at once, so another process can take the lock right after", () => {
    assert.equal(spawnSync("flock", ["-n", LOCK, "true"]).status, 0);
    assert.equal(spawnSync("flock", ["-n", LOCK, "true"]).status, 0); // free again immediately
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
    assert.equal(inv.stableKeySet, true);
    assert.equal(inv.approximate, true); // a live SCAN is never a snapshot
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

  it("execute needs --confirm, the --writers-stopped attestation for the same prefix and a HELD deploy lock", async () => {
    await clear();
    await seed();
    await assert.rejects(reset(r, { prefix: P, allowlist, execute: true }), UsageError);
    await assert.rejects(reset(r, { prefix: P, allowlist, execute: true, confirm: OTHER }), UsageError);
    await assert.rejects(reset(r, { prefix: P, allowlist, execute: true, confirm: P, deployLock: LOCK }), RefusedError);
    await assert.rejects(
      reset(r, { prefix: P, allowlist, execute: true, confirm: P, writersStopped: OTHER, deployLock: LOCK }),
      RefusedError,
    );
    // Lock free (nobody holds it): refused even with the attestation.
    await assert.rejects(
      reset(r, { prefix: P, allowlist, execute: true, confirm: P, writersStopped: P, deployLock: LOCK }),
      RefusedError,
    );
    assert.equal(await count(r, `${P}:s:*`), 8);
  });

  it("invalid limits passed to reset() delete nothing (no UNLINK is ever sent)", async () => {
    await clear();
    await seed();
    let unlinks = 0;
    const wrapped = { db: r.db, call: async (...a) => (a[0] === "UNLINK" && unlinks++, r.call(...a)) };
    for (const maxDelete of [NaN, Infinity, 0, -1, 1.5])
      await assert.rejects(
        reset(wrapped, {
          prefix: P,
          allowlist,
          execute: true,
          confirm: P,
          writersStopped: P,
          lockCheck: () => {},
          maxDelete,
        }),
        UsageError,
      );
    assert.equal(unlinks, 0);
    assert.equal(await count(r, `${P}:s:*`), 8);
  });

  it("execute deletes only that prefix's sessions, locks and flows (bounded batches); markers, replay keys, other prefixes and other DBs stay; a rerun is a no-op", async () => {
    await clear();
    await seed();
    const release = await holdLock();
    try {
      const ex = { prefix: P, allowlist, execute: true, confirm: P, writersStopped: P, deployLock: LOCK };
      const rep = await reset(r, { ...ex, batch: 3 });
      assert.equal(rep.acknowledgedDeleted, 11);
      assert.deepEqual(rep.after.keys, { s: 0, l: 0, f: 0, j: 1, m_sid: 1, m_sub: 1, other: 0 });
      assert.equal(await count(r, `${OTHER}:*`), 1);
      assert.equal(await count(r6, `${P}:*`), 1);
      const again = await reset(r, ex);
      assert.equal(again.acknowledgedDeleted, 0);
    } finally {
      release();
    }
  });

  const EXEC = () => ({ prefix: P, allowlist, execute: true, confirm: P, writersStopped: P, lockCheck: () => {} });

  it("refuses to execute when the two passes see different keys (a writer between them) and deletes nothing", async () => {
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
    await assert.rejects(reset(wrapped, EXEC()), RefusedError);
    assert.equal(await count(r, `${P}:s:*`), 8);
  });

  it("AUTH-P1-R08: a key EXPIRING between the passes is refused the same way, and the message does not claim a writer", async () => {
    await clear();
    await seed();
    let scans = 0;
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        const out = await r.call(...a);
        // Simulates expiry: a session key disappears between the two passes, with no writer involved.
        if (a[0] === "SCAN" && out[0] === "0" && ++scans === 1) await r.call("DEL", s("cur1"));
        return out;
      },
    };
    const err = await reset(wrapped, EXEC()).catch((e) => e);
    assert.ok(err instanceof RefusedError);
    assert.match(err.message, /an active writer, or keys expiring between the passes/);
    assert.doesNotMatch(err.message, /writers are still active/);
    assert.equal(await count(r, `${P}:s:*`), 7); // only the "expired" key is gone: the reset deleted nothing
  });

  it("an equal key set is NOT proof of quiescence: values changing between passes still give stableKeySet=true", async () => {
    await clear();
    await seed();
    let scans = 0;
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        const out = await r.call(...a);
        if (a[0] === "SCAN" && out[0] === "0" && ++scans === 1)
          await r.call("HSET", s("cur1"), "seen", "2", "rec", "rotated");
        return out;
      },
    };
    const inv = await inventory(wrapped, { prefix: P, allowlist, passes: 2 });
    assert.equal(inv.stableKeySet, true); // the tool cannot see the write: writer exclusion must come from outside
    assert.equal(inv.approximate, true);
  });

  it("a writer that appears AFTER the second pass is caught by the post-reset check: reported as an incomplete reset, not success", async () => {
    await clear();
    await seed();
    let first = true;
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        const out = await r.call(...a);
        if (a[0] === "UNLINK" && first) {
          first = false;
          await r.call("HSET", s("late"), "rec", "x", "sidh", "", "subh", "u9", "piat", "1", "exp", "9999999999999");
        }
        return out;
      },
    };
    await assert.rejects(reset(wrapped, EXEC()), (err) => {
      assert.ok(err instanceof IncompleteResetError);
      assert.equal(err.remaining, 1);
      return true;
    });
  });

  it("stops at the first failed batch; acknowledged count reported, the failed batch marked unknown; a rerun finishes the job", async () => {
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
    await assert.rejects(reset(wrapped, { ...EXEC(), batch: 4 }), (err) => {
      assert.ok(err instanceof IncompleteResetError);
      assert.equal(err.acknowledgedDeleted, 4);
      assert.equal(err.unknownOutcomeKeys, 4); // a non-reply failure: the batch's outcome is unknown
      return true;
    });
    const rest = await reset(r, EXEC());
    assert.equal(rest.acknowledgedDeleted, 7);
    assert.equal(rest.after.keys.s + rest.after.keys.l + rest.after.keys.f, 0);
  });

  it("refuses more than --max-delete keys", async () => {
    await clear();
    await seed();
    await assert.rejects(reset(r, { ...EXEC(), maxDelete: 5 }), RefusedError);
    assert.equal(await count(r, `${P}:s:*`), 8);
  });

  it("a lost reply AFTER Redis applied the batch: no exact total is claimed; the batch is reported as unknown", async () => {
    await clear();
    await seed();
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        if (a[0] === "UNLINK") {
          await r.call(...a); // applied ...
          throw Object.assign(new Error("Redis connection closed"), { transport: true }); // ... but the reply is lost
        }
        return r.call(...a);
      },
    };
    await assert.rejects(reset(wrapped, { ...EXEC(), batch: 20 }), (err) => {
      assert.ok(err instanceof IncompleteResetError);
      assert.equal(err.acknowledgedDeleted, 0);
      assert.equal(err.unknownOutcomeKeys, 11);
      assert.match(err.message, /UNKNOWN outcome/);
      return true;
    });
    assert.equal(await count(r, `${P}:s:*`), 0); // it WAS applied: hence "unknown", never "0 deleted"
  });

  it("a Redis error reply means the batch was not applied: reported as refused, not unknown", async () => {
    await clear();
    await seed();
    const wrapped = {
      db: r.db,
      call: async (...a) => {
        if (a[0] === "UNLINK") throw Object.assign(new Error("ERR simulated"), { redisReply: true });
        return r.call(...a);
      },
    };
    await assert.rejects(reset(wrapped, EXEC()), (err) => {
      assert.equal(err.unknownOutcomeKeys, 0);
      return true;
    });
    assert.equal(await count(r, `${P}:s:*`), 8);
  });
});
