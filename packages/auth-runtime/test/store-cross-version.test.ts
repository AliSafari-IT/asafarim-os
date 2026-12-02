/**
 * Session-store compatibility ACROSS runtime versions, against a REAL Redis (#448, review AUTH-P1-R06).
 *
 * Three implementations share one Redis, one key prefix and one secret, as two deployments of the same app would:
 *  - `v013`: auth-runtime 0.1.3 (`1ebf5b5`), BELOW the supported floor: records `iat` (app seconds), compares a logout
 *    token's provider `iat` with it, and writes a subject marker for every `sid` + `sub` token. Negative evidence only.
 *  - `v020`: auth-runtime 0.2.0 (`cf20155`), the supported rollback baseline. Its store code is byte-identical to 0.1.4
 *    (`dbc4377`), the historical format-compatible version.
 *  - `cur`: the store in this checkout.
 * `v013` and `v020` are pinned copies under test/fixtures/historical (never edited except their import paths).
 *
 * Record cohorts: C1 = written by 0.1.3 (`iat`, no `piat`); C2 = written by 0.1.4/0.2.0/current (`piat`, no `iat`).
 *
 * Needs IDENTITY_TEST_REDIS_URL (CI sets it; under CI a missing variable is a failure). Logical DB 8, own prefix.
 */
import { randomBytes } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId, type SessionStore, type StoredSession } from "../src/index.ts";
import { createRedisStore as currentStore } from "../src/stores/redis.ts";
import { createRedisStore as store013 } from "./fixtures/historical/redis-store-0.1.3.ts";
import { createRedisStore as store020 } from "./fixtures/historical/redis-store-0.2.0.ts";
import { session } from "./store-contract.ts";

const URL_ = process.env.IDENTITY_TEST_REDIS_URL;
if (process.env.CI && !URL_) throw new Error("IDENTITY_TEST_REDIS_URL must be set in CI");

function redisDb8(url: string) {
  const u = new URL(url);
  u.pathname = "/8";
  return u.href;
}

const SECRET = randomBytes(32).toString("base64url");
const PREFIX = `xver-${randomBytes(4).toString("hex")}`;
const now = Date.now();
const pSec = Math.floor(now / 1000);
const TTL = 3600_000;

if (!URL_) {
  describe("session store across versions (needs IDENTITY_TEST_REDIS_URL)", () => {
    it("is not configured here; CI sets it and fails without it", () => {
      expect(process.env.CI).toBeUndefined();
    });
  });
} else {
  const redis = new Redis(redisDb8(URL_));
  const make = (f: typeof currentStore) => f({ redis, secret: SECRET, prefix: PREFIX }) as SessionStore;
  const v013 = make(store013 as unknown as typeof currentStore);
  const v020 = make(store020 as unknown as typeof currentStore);
  const cur = make(currentStore);
  const supported = { v020, cur } as const;

  beforeAll(async () => {
    await redis.ping();
  });
  afterAll(async () => {
    const keys = await redis.keys(`${PREFIX}*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
  });

  /** A session for one person in one browser. `appSkewMs` moves only the app's clock (issuedAt), never the provider's. */
  const rec = (sub: string, sid: string, o: { piat?: number; appSkewMs?: number } = {}): StoredSession =>
    session(
      {
        identityKey: { iss: "https://id.example", sub },
        sid,
        issuedAt: now + (o.appSkewMs ?? 0),
        ...(o.piat !== undefined ? { providerIssuedAt: o.piat } : {}),
      },
      now,
    );
  const read = (s: SessionStore, id: string) => s.get(id, { touch: false, idleMs: null, now });
  const uniq = (tag: string) => `${tag}-${randomBytes(3).toString("hex")}`;
  const jti = () => `jti-${newId()}`;

  describe("C1 (written by 0.1.3) read by the supported versions", () => {
    for (const [name, reader] of Object.entries(supported)) {
      it(`${name}: reads, locks and updates a C1 record (a store update, as a token refresh would make); the update does not extend the key's lifetime and adds no provider time`, async () => {
        // Its own prefix, so the single session key there is this record's.
        const prefix = `${PREFIX}-ttl-${randomBytes(2).toString("hex")}`;
        const old = (store013 as unknown as typeof currentStore)({ redis, secret: SECRET, prefix });
        const rdr =
          name === "cur"
            ? currentStore({ redis, secret: SECRET, prefix })
            : (store020 as unknown as typeof currentStore)({ redis, secret: SECRET, prefix });
        const id = newId();
        const r = rec(uniq("c1"), uniq("sid"));
        expect(await old.create(id, r, { now })).toBe(true);
        const [key] = await redis.keys(`${prefix}:s:*`);
        const ttlBefore = await redis.pttl(key!);
        expect(ttlBefore).toBeGreaterThan(0);
        const got = await rdr.get(id, { touch: false, idleMs: null, now });
        expect(got.status).toBe("ok");
        if (got.status !== "ok") return;
        expect(got.session.accessToken).toBe(r.accessToken);
        const lock = (await rdr.acquireRefresh(id, 30_000))!;
        expect(await rdr.update(id, { ...got.session, accessToken: "rotated" }, lock, { now })).toBe(true);
        await rdr.releaseRefresh(id, lock);
        const ttlAfter = await redis.pttl(key!);
        expect(ttlAfter).toBeGreaterThan(0);
        expect(ttlAfter).toBeLessThanOrEqual(ttlBefore); // never extended
        const after = await rdr.get(id, { touch: false, idleMs: null, now });
        expect(after.status === "ok" && after.session.accessToken).toBe("rotated");
        expect(after.status === "ok" && after.session.providerIssuedAt).toBeUndefined();
        expect(after.status === "ok" && after.session.expiresAt).toBe(r.expiresAt);
        const left = await redis.keys(`${prefix}*`);
        if (left.length) await redis.del(...left);
      });

      it(`${name}: a sid logout revokes exactly that C1 session, whatever the app clock; the same person's other browser stays`, async () => {
        const sub = uniq("c1sid");
        const [one, two] = [newId(), newId()];
        const [sidOne, sidTwo] = [uniq("b-1"), uniq("b-2")];
        expect(await v013.create(one, rec(sub, sidOne, { appSkewMs: +600_000 }), { now })).toBe(true);
        expect(await v013.create(two, rec(sub, sidTwo), { now })).toBe(true);
        // A provider logout token issued "now": before the ahead-clock session's app time (the 0.1.3 skew defect case).
        expect(await reader.recordLogout({ jti: jti(), iat: pSec, sid: sidOne, sub, ttlMs: TTL })).toBe(true);
        expect(await read(reader, one)).toEqual({ status: "revoked" });
        expect((await read(reader, two)).status).toBe("ok");
      });

      it(`${name}: a sub-only logout ends a C1 session (no provider time: forced re-authentication)`, async () => {
        const sub = uniq("c1sub");
        const id = newId();
        await v013.create(id, rec(sub, uniq("sid"), { appSkewMs: +600_000 }), { now });
        await reader.recordLogout({ jti: jti(), iat: pSec - 3600, sub, ttlMs: TTL });
        expect(await read(reader, id)).toEqual({ status: "revoked" });
      });
    }
  });

  describe("C2 shared between the supported versions (0.2.0 baseline <-> current)", () => {
    const pairs = [
      ["v020", v020, "cur", cur],
      ["cur", cur, "v020", v020],
    ] as const;
    for (const [wName, writer, rName, reader] of pairs) {
      it(`${wName} writes, ${rName} reads and updates it under its lock (a store update, as a token refresh would make), and the writer reads the result`, async () => {
        const id = newId();
        const r = rec(uniq("c2"), uniq("sid"), { piat: pSec - 5 });
        expect(await writer.create(id, r, { now })).toBe(true);
        const got = await read(reader, id);
        expect(got.status === "ok" && got.session.providerIssuedAt).toBe(pSec - 5);
        const lock = (await reader.acquireRefresh(id, 30_000))!;
        expect(await writer.acquireRefresh(id, 30_000)).toBeNull(); // one refresher across versions
        expect(await reader.update(id, { ...r, accessToken: "rotated" }, lock, { now })).toBe(true);
        await reader.releaseRefresh(id, lock);
        const back = await read(writer, id);
        expect(back.status === "ok" && back.session.accessToken).toBe("rotated");
        expect(back.status === "ok" && back.session.providerIssuedAt).toBe(pSec - 5); // the store update keeps provider time
      });

      it(`${wName} writes; a sid+sub logout recorded by ${rName} ends only the named browser (app clock ±10 min)`, async () => {
        const sub = uniq("two");
        const [sidA, sidB] = [uniq("x-1"), uniq("x-2")];
        const [a, b] = [newId(), newId()];
        expect(await writer.create(a, rec(sub, sidA, { piat: pSec - 10, appSkewMs: +600_000 }), { now })).toBe(true);
        expect(await writer.create(b, rec(sub, sidB, { piat: pSec - 10, appSkewMs: -600_000 }), { now })).toBe(true);
        expect(await reader.recordLogout({ jti: jti(), iat: pSec, sid: sidA, sub, ttlMs: TTL })).toBe(true);
        expect(await read(writer, a)).toEqual({ status: "revoked" });
        expect((await read(writer, b)).status).toBe("ok");
      });

      it(`${wName} writes; a sub-only cutoff recorded by ${rName} is on the provider's clock (same second revoked, later kept)`, async () => {
        const sub = uniq("cut");
        const [same, later] = [newId(), newId()];
        await writer.create(same, rec(sub, uniq("s"), { piat: pSec, appSkewMs: -600_000 }), { now });
        await writer.create(later, rec(sub, uniq("s"), { piat: pSec + 1, appSkewMs: +600_000 }), { now });
        await reader.recordLogout({ jti: jti(), iat: pSec, sub, ttlMs: TTL });
        expect(await read(writer, same)).toEqual({ status: "revoked" });
        expect((await read(writer, later)).status).toBe("ok");
      });

      it(`a logout recorded by ${rName} while ${wName} holds the refresh lock: the update is refused, nothing resurrected`, async () => {
        const sub = uniq("race");
        const id = newId();
        const sid = uniq("race");
        const r = rec(sub, sid, { piat: pSec - 1 });
        expect(await writer.create(id, r, { now })).toBe(true);
        const lock = (await writer.acquireRefresh(id, 30_000))!;
        await reader.recordLogout({ jti: jti(), iat: pSec, sid, ttlMs: TTL });
        expect(await writer.update(id, { ...r, accessToken: "late" }, lock, { now })).toBe(false);
        expect(await read(reader, id)).toEqual({ status: "missing" });
      });

      it(`a replayed jti is refused across versions (${wName} first, then ${rName})`, async () => {
        const j = jti();
        expect(await writer.recordLogout({ jti: j, iat: pSec, sid: uniq("r"), ttlMs: TTL })).toBe(true);
        expect(await reader.recordLogout({ jti: j, iat: pSec, sid: uniq("r"), ttlMs: TTL })).toBe(false);
      });

      it(`a stale lock taken by ${wName} lapses and ${rName} can take the refresh lock`, async () => {
        const id = newId();
        await writer.create(id, rec(uniq("lock"), uniq("s"), { piat: pSec }), { now });
        expect(await writer.acquireRefresh(id, 50)).not.toBeNull();
        await new Promise((r) => setTimeout(r, 80));
        expect(await reader.acquireRefresh(id, 30_000)).not.toBeNull();
      });
    }

    it("missing, empty or non-numeric provider time (damaged metadata) is treated as unknown: a sub-only logout ends the session", async () => {
      for (const bad of ["", "abc", null]) {
        // Its own prefix, so the one session key in it is this record's.
        const prefix = `${PREFIX}-bad-${randomBytes(2).toString("hex")}`;
        const own = currentStore({ redis, secret: SECRET, prefix });
        const sub = uniq("bad");
        const id = newId();
        await own.create(id, rec(sub, uniq("s"), { piat: pSec - 3600 }), { now });
        const [key] = await redis.keys(`${prefix}:s:*`);
        if (bad === null) await redis.hdel(key!, "piat");
        else await redis.hset(key!, "piat", bad);
        expect((await own.get(id, { touch: false, idleMs: null, now })).status, `${bad} before logout`).toBe("ok");
        await own.recordLogout({ jti: jti(), iat: pSec - 7200, sub, ttlMs: TTL }); // a cutoff long BEFORE its real piat
        expect(await own.get(id, { touch: false, idleMs: null, now }), JSON.stringify(bad)).toEqual({
          status: "revoked",
        });
        const left = await redis.keys(`${prefix}*`);
        if (left.length) await redis.del(...left);
      }
    });

    it("expiry: a record past its absolute bound reads as expired in every supported version and is deleted", async () => {
      const id = newId();
      await v020.create(id, { ...rec(uniq("exp"), uniq("s"), { piat: pSec }), expiresAt: now + 1000 }, { now });
      expect(await cur.get(id, { touch: false, idleMs: null, now: now + 2000 })).toEqual({ status: "expired" });
      expect(await read(v020, id)).toEqual({ status: "missing" });
    });
  });

  describe("NEGATIVE evidence: 0.1.3 (below the floor) against current-format records and logout semantics", () => {
    it("0.1.3 reads a C2 record only while no logout marker exists; with a marker for its sid the read errors (fails that request)", async () => {
      const sub = uniq("neg");
      const id = newId();
      await cur.create(id, rec(sub, "n-1", { piat: pSec - 5 }), { now });
      expect((await read(v013, id)).status).toBe("ok");
      // A marker for ANOTHER sid of the same subject is enough for 0.1.3 to compare against its missing `iat`.
      await cur.recordLogout({ jti: jti(), iat: pSec, sub, ttlMs: TTL });
      await expect(read(v013, id)).rejects.toThrow();
    });

    it("0.1.3 cannot save a token refresh on a C2 record (its UPDATE needs `iat`)", async () => {
      const id = newId();
      const r = rec(uniq("neg-up"), uniq("s"), { piat: pSec });
      await cur.create(id, r, { now });
      const lock = (await v013.acquireRefresh(id, 30_000))!;
      expect(await v013.update(id, { ...r, accessToken: "rotated" }, lock, { now })).toBe(false);
    });

    it("0.1.3 keeps its known logout defects: a sid+sub token also ends the person's other browser", async () => {
      const sub = uniq("neg-two");
      const [a, b] = [newId(), newId()];
      await cur.create(a, rec(sub, "nb-1", { piat: pSec - 10 }), { now });
      await cur.create(b, rec(sub, "nb-2", { piat: pSec - 10 }), { now });
      await v013.recordLogout({ jti: jti(), iat: pSec, sid: "nb-1", sub, ttlMs: TTL }); // writes sid AND sub markers
      expect(await read(cur, a)).toEqual({ status: "revoked" });
      expect(await read(cur, b)).toEqual({ status: "revoked" }); // the other browser: the defect #446 fixed
    });

    it("0.1.3 keeps its known clock-skew defect: with the app clock ahead, a delivered sid logout is ignored", async () => {
      const id = newId();
      await v013.create(id, rec(uniq("neg-skew"), "ns-1", { appSkewMs: +600_000 }), { now });
      await v013.recordLogout({ jti: jti(), iat: pSec, sid: "ns-1", ttlMs: TTL });
      expect((await read(v013, id)).status).toBe("ok"); // not revoked: the defect
      expect(await read(cur, id)).toEqual({ status: "revoked" }); // the supported versions revoke it
    });
  });
}
