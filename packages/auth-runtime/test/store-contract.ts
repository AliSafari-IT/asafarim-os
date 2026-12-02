import { describe, expect, it } from "vitest";
import { newId, type FlowStore, type SessionStore, type StoredSession } from "../src/index.ts";

export type Store = SessionStore & FlowStore;

export function session(over: Partial<StoredSession> = {}, nowMs = Date.now()): StoredSession {
  return {
    version: 1,
    identityKey: { iss: "https://id.example", sub: `sub-${newId().slice(0, 8)}` },
    sid: `sid-${newId().slice(0, 8)}`,
    authTime: Math.floor(nowMs / 1000),
    issuedAt: nowMs,
    expiresAt: nowMs + 12 * 3600_000,
    accessToken: `access-token-${newId()}`,
    refreshToken: `refresh-token-${newId()}`,
    accessExpiresAt: nowMs + 600_000,
    lastCheckedAt: nowMs,
    csrf: newId(),
    ...over,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The behaviour every SessionStore / FlowStore must have. The runtime depends on exactly this. */
export function describeStoreContract(label: string, make: () => Promise<Store>) {
  describe(`${label}: store contract`, () => {
    const now = Date.now();
    const read = (s: Store, id: string, o: Partial<{ touch: boolean; idleMs: number | null; now: number }> = {}) =>
      s.get(id, { touch: false, idleMs: null, now, ...o });

    it("creates and reads a session; a missing id is missing", async () => {
      const s = await make();
      const rec = session({}, now);
      const id = newId();
      expect(await s.create(id, rec, { now })).toBe(true);
      const r = await read(s, id);
      expect(r).toMatchObject({ status: "ok" });
      if (r.status === "ok") expect(r.session).toEqual(rec);
      expect(await read(s, newId())).toEqual({ status: "missing" });
    });

    it("applies the absolute bound and deletes the record", async () => {
      const s = await make();
      const id = newId();
      const rec = session({}, now);
      await s.create(id, rec, { now });
      expect(await read(s, id, { now: rec.expiresAt - 1 })).toMatchObject({ status: "ok" });
      expect(await read(s, id, { now: rec.expiresAt })).toEqual({ status: "expired" });
      expect(await read(s, id)).toEqual({ status: "missing" });
    });

    it("applies the idle bound; touch slides it, a non-touching read does not", async () => {
      const s = await make();
      const id = newId();
      await s.create(id, session({}, now), { now });
      const idle = 60_000;
      expect(await read(s, id, { idleMs: idle, now: now + 50_000, touch: true })).toMatchObject({ status: "ok" });
      expect(await read(s, id, { idleMs: idle, now: now + 100_000, touch: false })).toMatchObject({ status: "ok" }); // 50 s since the touch
      expect(await read(s, id, { idleMs: idle, now: now + 120_000, touch: false })).toEqual({ status: "idle" }); // 70 s since the touch
      expect(await read(s, id)).toEqual({ status: "missing" });
    });

    // ---- #444: back-channel logout correctness (clock skew, sid / sub scope) -------------------------------------------
    // Sessions carry `providerIssuedAt` (the ID token's iat, provider seconds) and `issuedAt` (the app's clock, ms). The
    // app clock is deliberately skewed in these tests: no outcome may depend on it.
    const pSec = Math.floor(now / 1000); // "provider now", seconds
    const person = (sub: string, sid: string, piat: number | undefined, appSkewMs = 0) =>
      session(
        {
          identityKey: { iss: "https://id.example", sub },
          sid,
          ...(piat !== undefined ? { providerIssuedAt: piat } : {}),
          issuedAt: now + appSkewMs,
        },
        now,
      );

    it("#444 sid: a logout revokes exactly that provider session whatever the clocks say (app clock +10 min or -10 min); the jti is single use; a late create for that sid is refused", async () => {
      const s = await make();
      const ahead = person("p-sid", "sid-x", pSec - 60, +600_000);
      const behind = person("p-sid2", "sid-y", pSec - 60, -600_000);
      const [a, b] = [newId(), newId()];
      expect(await s.create(a, ahead, { now })).toBe(true);
      expect(await s.create(b, behind, { now })).toBe(true);
      // Logout tokens issued "now" by the provider, i.e. before the ahead-clock session's app time.
      expect(await s.recordLogout({ jti: "x-1", iat: pSec, sid: "sid-x", ttlMs: 3600_000 })).toBe(true);
      expect(await s.recordLogout({ jti: "x-1", iat: pSec, sid: "sid-x", ttlMs: 3600_000 })).toBe(false); // replay
      expect(await s.recordLogout({ jti: "y-1", iat: pSec - 3600, sid: "sid-y", ttlMs: 3600_000 })).toBe(true); // old iat
      expect(await read(s, a)).toEqual({ status: "revoked" });
      expect(await read(s, b)).toEqual({ status: "revoked" });
      // A session for an ended provider session cannot be created afterwards (a delayed callback, say).
      expect(await s.create(newId(), person("p-sid", "sid-x", pSec + 30), { now })).toBe(false);
    });

    it("#444 sid + sub in one token: only the named browser session ends; the same person's other browser (another sid) stays", async () => {
      const s = await make();
      const [one, two] = [newId(), newId()];
      await s.create(one, person("p-two", "browser-1", pSec - 10), { now });
      await s.create(two, person("p-two", "browser-2", pSec - 10), { now });
      expect(await s.recordLogout({ jti: "b-1", iat: pSec, sid: "browser-1", sub: "p-two", ttlMs: 3600_000 })).toBe(
        true,
      );
      expect(await read(s, one)).toEqual({ status: "revoked" });
      expect(await read(s, two)).toMatchObject({ status: "ok" });
      // And a new session of that person (new provider session) is created normally.
      expect(await s.create(newId(), person("p-two", "browser-3", pSec + 1), { now })).toBe(true);
    });

    it("#444 sub only: a cutoff on the provider's clock; ID tokens issued at or before the logout (same second included) end, later ones stay, whatever the app clock", async () => {
      const s = await make();
      const L = pSec;
      const ids = { before: newId(), same: newId(), after: newId(), afterSkewed: newId(), other: newId() };
      await s.create(ids.before, person("p-sub", "s-1", L - 1), { now });
      await s.create(ids.same, person("p-sub", "s-2", L), { now });
      await s.create(ids.after, person("p-sub", "s-3", L + 1, -600_000), { now }); // app clock 10 min behind
      await s.create(ids.afterSkewed, person("p-sub", "s-4", L + 2, +600_000), { now }); // app clock 10 min ahead
      await s.create(ids.other, person("p-other", "s-5", L - 100), { now });
      expect(await s.recordLogout({ jti: "u-1", iat: L, sub: "p-sub", ttlMs: 3600_000 })).toBe(true);
      expect(await read(s, ids.before)).toEqual({ status: "revoked" });
      expect(await read(s, ids.same)).toEqual({ status: "revoked" }); // same second: conservative
      expect(await read(s, ids.after)).toMatchObject({ status: "ok" });
      expect(await read(s, ids.afterSkewed)).toMatchObject({ status: "ok" });
      expect(await read(s, ids.other)).toMatchObject({ status: "ok" });
      // Creating: covered by the cutoff -> refused; provably after it -> allowed.
      expect(await s.create(newId(), person("p-sub", "s-6", L), { now })).toBe(false);
      expect(await s.create(newId(), person("p-sub", "s-7", L + 1), { now })).toBe(true);
      // A later subject-wide logout moves the cutoff forward, an older one never moves it back.
      expect(await s.recordLogout({ jti: "u-2", iat: L - 50, sub: "p-sub", ttlMs: 3600_000 })).toBe(true);
      expect(await read(s, ids.after)).toMatchObject({ status: "ok" });
    });

    it("#444 delayed delivery: a logout that arrives minutes late still ends what it names and nothing newer", async () => {
      const s = await make();
      const L = pSec - 300; // the provider issued the logout 5 minutes ago; it is recorded only now
      const [old, fresh, sidOld] = [newId(), newId(), newId()];
      await s.create(old, person("p-late", "l-1", L - 20), { now });
      await s.create(fresh, person("p-late", "l-2", L + 120), { now }); // signed in again 2 minutes after the logout
      await s.create(sidOld, person("p-late2", "l-3", L - 20), { now });
      await s.recordLogout({ jti: "late-sub", iat: L, sub: "p-late", ttlMs: 3600_000 });
      await s.recordLogout({ jti: "late-sid", iat: L, sid: "l-3", ttlMs: 3600_000 });
      expect(await read(s, old)).toEqual({ status: "revoked" });
      expect(await read(s, fresh)).toMatchObject({ status: "ok" });
      expect(await read(s, sidOld)).toEqual({ status: "revoked" });
    });

    it("#444 a record without providerIssuedAt (written before #444) ends on a subject-wide logout (forced re-authentication) and is unaffected by another session's sid logout", async () => {
      const s = await make();
      const [legacy, legacy2] = [newId(), newId()];
      await s.create(legacy, person("p-legacy", "g-1", undefined), { now });
      await s.create(legacy2, person("p-legacy2", "g-2", undefined), { now });
      await s.recordLogout({ jti: "g-sid", iat: pSec, sid: "g-other", ttlMs: 3600_000 });
      expect(await read(s, legacy)).toMatchObject({ status: "ok" });
      await s.recordLogout({ jti: "g-sub", iat: pSec - 3600, sub: "p-legacy", ttlMs: 3600_000 });
      expect(await read(s, legacy)).toEqual({ status: "revoked" });
      expect(await read(s, legacy2)).toMatchObject({ status: "ok" });
    });

    it("#444 a refresh racing a logout: the update after the marker is refused and the session is gone (no resurrection)", async () => {
      const s = await make();
      const id = newId();
      const rec = person("p-race", "r-1", pSec - 5);
      await s.create(id, rec, { now });
      const lock = (await s.acquireRefresh(id, 30_000))!;
      await s.recordLogout({ jti: "r-sid", iat: pSec, sid: "r-1", ttlMs: 3600_000 });
      expect(await s.update(id, { ...rec, accessToken: "rotated" }, lock, { now })).toBe(false);
      expect(await read(s, id)).toEqual({ status: "missing" });
      // Same for a subject-wide logout.
      const id2 = newId();
      const rec2 = person("p-race2", "r-2", pSec - 5);
      await s.create(id2, rec2, { now });
      const lock2 = (await s.acquireRefresh(id2, 30_000))!;
      await s.recordLogout({ jti: "r-sub", iat: pSec, sub: "p-race2", ttlMs: 3600_000 });
      expect(await s.update(id2, { ...rec2, accessToken: "rotated" }, lock2, { now })).toBe(false);
      expect(await read(s, id2)).toEqual({ status: "missing" });
    });

    it("a back-channel logout by sub revokes every session of that subject only", async () => {
      const s = await make();
      const mine = person("person-a", "sid-a", pSec - 1);
      const other = person("person-b", "sid-b", pSec - 1);
      const [a, b] = [newId(), newId()];
      await s.create(a, mine, { now });
      await s.create(b, other, { now });
      await s.recordLogout({ jti: "jti-sub", iat: pSec, sub: "person-a", ttlMs: 3600_000 });
      expect(await read(s, a)).toEqual({ status: "revoked" });
      expect(await read(s, b)).toMatchObject({ status: "ok" });
    });

    it("update succeeds only with the held lock, on a live session", async () => {
      const s = await make();
      const id = newId();
      const rec = session({}, now);
      await s.create(id, rec, { now });
      const next = { ...rec, accessToken: "access-token-rotated-xxxxxxxx" };
      expect(await s.update(id, next, { token: "no-lock-held" }, { now })).toBe(false);
      const lock = await s.acquireRefresh(id, 5000);
      expect(lock).not.toBeNull();
      expect(await s.update(id, next, { token: "someone-else" }, { now })).toBe(false);
      expect(await s.update(id, next, lock!, { now })).toBe(true);
      const r = await read(s, id);
      if (r.status === "ok") expect(r.session.accessToken).toBe(next.accessToken);
      await s.releaseRefresh(id, lock!);
      expect(await s.update(id, next, lock!, { now })).toBe(false); // lock released
      await s.destroy(id);
      const lock2 = await s.acquireRefresh(id, 5000);
      expect(await s.update(id, next, lock2!, { now })).toBe(false); // session gone
    });

    it("update refuses a session revoked meanwhile", async () => {
      const s = await make();
      const id = newId();
      const rec = session({ sid: "sid-race" }, now);
      await s.create(id, rec, { now });
      const lock = (await s.acquireRefresh(id, 5000))!;
      await s.recordLogout({ jti: "jti-race", iat: Math.floor(now / 1000) + 1, sid: "sid-race", ttlMs: 60_000 });
      expect(await s.update(id, rec, lock, { now })).toBe(false);
    });

    it("the refresh lock is exclusive, renewable by its owner only, and lapses with its lease", async () => {
      const s = await make();
      const id = newId();
      const a = await s.acquireRefresh(id, 80);
      expect(a).not.toBeNull();
      expect(await s.acquireRefresh(id, 80)).toBeNull();
      expect(await s.renewRefresh(id, { token: "other" }, 80)).toBe(false);
      expect(await s.renewRefresh(id, a!, 200)).toBe(true);
      await sleep(120);
      expect(await s.acquireRefresh(id, 80)).toBeNull(); // renewed to 200 ms
      await sleep(150);
      const b = await s.acquireRefresh(id, 80);
      expect(b).not.toBeNull(); // lapsed
      expect(await s.renewRefresh(id, a!, 80)).toBe(false); // the old owner has lost it
      await s.releaseRefresh(id, a!); // releasing someone else's lock does nothing
      expect(await s.acquireRefresh(id, 80)).toBeNull();
      await s.releaseRefresh(id, b!);
      expect(await s.acquireRefresh(id, 80)).not.toBeNull();
    });

    it("exactly one of many concurrent acquirers gets the lock", async () => {
      const s = await make();
      const id = newId();
      const got = await Promise.all(Array.from({ length: 25 }, () => s.acquireRefresh(id, 2000)));
      expect(got.filter(Boolean)).toHaveLength(1);
    });

    it("flows are single use and expire", async () => {
      const s = await make();
      const flow = { state: "s", nonce: "n", verifier: "v".repeat(43), returnTo: "/x", fresh: false, createdAt: now };
      const id = newId();
      await s.put(id, flow, 5000);
      expect(await s.take(id)).toEqual(flow);
      expect(await s.take(id)).toBeNull();
      const id2 = newId();
      await s.put(id2, flow, 40);
      await sleep(90);
      expect(await s.take(id2)).toBeNull();
      expect(await s.take(newId())).toBeNull();
    });
  });
}
