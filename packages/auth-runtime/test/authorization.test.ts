/**
 * UNIT tests of #443: app authorization refreshed from the provider's CURRENT claims (`hooks.refreshAuthorization`).
 * A fake provider client and the in-memory store prove the runtime's own logic: its separate freshness clock, the
 * serialization of read and commit, fail-closed handling and backward compatibility. The real-provider evidence is
 * core/identity/test/auth-runtime.authorization.integration.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  AuthorizationUnavailableError,
  IdentityUnavailableError,
  ProfileDeniedError,
  RefreshBusyError,
  RefreshOwnershipLostError,
  rolesClaim,
  type ProviderClaims,
  type SessionStore,
  type SessionView,
} from "../src/index.ts";
import { createSessionRuntime, type SessionRuntimeOptions } from "../src/session.ts";
import { createMemoryStore } from "../src/stores/memory.ts";
import { BOUNDS, ORIGIN, clock, fakeOidc, signIn } from "./helpers.ts";

const rolesOf = (v: SessionView) => ((v.authz as { roles?: string[] } | undefined)?.roles ?? []).slice().sort();

/** A runtime with the opt-in hook: roles from the claims, and policies that need a role. */
function setup(
  o: {
    hooks?: SessionRuntimeOptions["hooks"];
    wrapStore?: (s: SessionStore) => SessionStore;
    realSleep?: boolean;
    fake?: Parameters<typeof fakeOidc>[1];
    bounds?: typeof BOUNDS;
  } = {},
) {
  const c = clock();
  const { client, state } = fakeOidc(c, o.fake);
  const memory = createMemoryStore({ clock: c.now });
  const store = o.wrapStore ? o.wrapStore(memory) : memory;
  const mapped: ProviderClaims[] = [];
  const audits: unknown[][] = [];
  const runtime = createSessionRuntime({
    oidc: client,
    store,
    flows: memory,
    bounds: o.bounds ?? BOUNDS,
    origin: ORIGIN,
    policies: ["tester", "admin"],
    hooks: o.hooks ?? {
      refreshAuthorization: async ({ claims }) => {
        mapped.push(claims);
        return { roles: rolesClaim(claims) };
      },
      authorize: async (session, policy) => policy === "access" || rolesOf(session).includes(policy),
    },
    deps: {
      now: c.now,
      ...(o.realSleep ? {} : { sleep: async () => {} }),
      audit: (e, d) => audits.push([e, d]),
    },
  });
  return { c, state, store, memory, runtime, mapped, audits };
}

const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
};

describe("unit: #443 authorization refresh", () => {
  it("initialization: the first resolution loads current roles before any policy is evaluated (no blind interval)", async () => {
    const { runtime, state, mapped } = setup();
    state.roles = ["tester"];
    const { sessionId } = await signIn(runtime);
    expect(state.userinfoCalls).toBe(0); // nothing at the callback itself
    const h = await runtime.require(sessionId, { policy: "tester" });
    expect(state.userinfoCalls).toBe(1);
    expect(rolesOf(h.view)).toEqual(["tester"]);
    expect(mapped[0]).toEqual({ sub: "subject-1", roles: ["tester"] });
  });

  it("A1 role removed while the account stays active: served until revalidateMs (the documented stale window), denied after it; the session and ordinary access remain", async () => {
    const { runtime, state, c, memory } = setup();
    state.roles = ["tester", "admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    state.roles = ["tester"];
    c.advance(BOUNDS.revalidateMs); // exactly at the bound: still the earlier answer
    await expect(runtime.require(sessionId, { policy: "admin" })).resolves.toBeTruthy();
    c.advance(1);
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toMatchObject({
      code: new ProfileDeniedError("policy").code,
      reason: "policy",
    });
    await expect(runtime.require(sessionId, { policy: "tester" })).resolves.toBeTruthy();
    await expect(runtime.require(sessionId)).resolves.toBeTruthy();
    expect((await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() })).status).toBe("ok");
    const st = await runtime.state(sessionId);
    expect(st.authorized).toEqual({ tester: true, admin: false });
  });

  it("A2 role granted while signed in: appears after one revalidation, no new sign-in", async () => {
    const { runtime, state, c } = setup();
    state.roles = [];
    const { sessionId } = await signIn(runtime);
    await expect(runtime.require(sessionId, { policy: "tester" })).rejects.toBeInstanceOf(ProfileDeniedError);
    state.roles = ["tester"];
    c.advance(BOUNDS.revalidateMs + 1);
    await expect(runtime.require(sessionId, { policy: "tester" })).resolves.toBeTruthy();
  });

  it("a token refresh does not advance authorization freshness: roles are re-read at revalidateMs even though the refresh just checked liveness", async () => {
    // Access token of 50 s: with the 10 s refresh skew it is refreshed at 40 s; authorization is still due at 60 s.
    const { runtime, state, c, memory } = setup({ fake: { expiresIn: 50 } });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" }); // t=0: loaded
    c.advance(41_000);
    await runtime.require(sessionId, { policy: "admin" }); // t=41 s: refreshed
    expect(state.refreshCalls).toBe(1);
    const afterRefresh = await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() });
    if (afterRefresh.status !== "ok") throw new Error("session lost");
    expect(afterRefresh.session.lastCheckedAt).toBe(c.now());
    expect(afterRefresh.session.authzCheckedAt).toBe(c.now() - 41_000);
    state.roles = [];
    c.advance(19_001); // 60.001 s after the roles were read, 19 s after the refresh
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });

  it("role removal coincident with an access-token refresh: the refresh happens and the removal applies on the same request", async () => {
    const { runtime, state, c } = setup();
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    state.roles = [];
    c.advance(600_000); // access token (600 s) due AND authorization due
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
    expect(state.refreshCalls).toBe(1);
    await expect(runtime.require(sessionId)).resolves.toBeTruthy();
  });

  it("A3 identity outage during the check: the request is denied, the session is kept and keeps its last answer for nothing; back up, it works", async () => {
    const { runtime, state, c, memory } = setup();
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    c.advance(BOUNDS.revalidateMs + 1);
    state.userinfo = "down";
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(IdentityUnavailableError);
    // Not even the app-wide gate or the header answer is given from the stale data.
    await expect(runtime.require(sessionId)).rejects.toBeInstanceOf(IdentityUnavailableError);
    await expect(runtime.state(sessionId)).rejects.toBeInstanceOf(IdentityUnavailableError);
    expect((await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() })).status).toBe("ok");
    state.userinfo = "ok";
    await expect(runtime.require(sessionId, { policy: "admin" })).resolves.toBeTruthy();
  });

  it("provider rejection during the check ends the session", async () => {
    const { runtime, state, c } = setup();
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId);
    c.advance(BOUNDS.revalidateMs + 1);
    state.userinfo = "reject";
    expect(await runtime.current(sessionId)).toBeNull();
  });

  it("missing or malformed roles grant nothing (the earlier privileged array is never kept)", async () => {
    const { runtime, state, c } = setup();
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    for (const bad of [undefined, "admin", ["admin", 5], ["admin", ""], [["admin"]], { admin: true }, null]) {
      state.roles = bad;
      c.advance(BOUNDS.revalidateMs + 1);
      const h = await runtime.require(sessionId);
      expect(rolesOf(h.view), JSON.stringify(bad)).toEqual([]);
      await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
      state.roles = ["admin"]; // restore between cases so each starts privileged
      c.advance(BOUNDS.revalidateMs + 1);
      await runtime.require(sessionId, { policy: "admin" });
    }
    expect(rolesClaim({ sub: "s", roles: Array.from({ length: 257 }, (_, i) => `r${i}`) })).toEqual([]);
    expect(rolesClaim({ sub: "s", roles: ["a", "a", "b"] })).toEqual(["a", "b"]);
  });

  it("a mapping that throws denies (AuthorizationUnavailableError), keeps the session, and never serves the earlier data", async () => {
    let fail = false;
    const { runtime, state, c } = setup({
      hooks: {
        refreshAuthorization: async ({ claims }) => {
          if (fail) throw new Error("app bug");
          return { roles: rolesClaim(claims) };
        },
        authorize: async (session, policy) => policy === "access" || rolesOf(session).includes(policy),
      },
    });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    fail = true;
    c.advance(BOUNDS.revalidateMs + 1);
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(AuthorizationUnavailableError);
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(AuthorizationUnavailableError);
    fail = false;
    await expect(runtime.require(sessionId, { policy: "admin" })).resolves.toBeTruthy();
  });

  it("A4 concurrent checks are serialized: one userinfo in flight per session, waiters use its committed result, no second read", async () => {
    const { runtime, state, c } = setup({ realSleep: true });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId);
    c.advance(BOUNDS.revalidateMs + 1);
    const gate = deferred();
    state.userinfoGate = () => gate.promise;
    const before = state.userinfoCalls;
    const a = runtime.require(sessionId, { policy: "admin" });
    const b = runtime.require(sessionId, { policy: "admin" });
    await new Promise((r) => setTimeout(r, 250)); // b is waiting for the lock, polling
    expect(state.userinfoCalls - before).toBe(1);
    gate.release();
    await expect(Promise.all([a, b])).resolves.toHaveLength(2);
    expect(state.userinfoCalls - before).toBe(1);
    expect(state.userinfoMaxInFlight).toBe(1);
  });

  it("two overlapping checks whose responses would arrive in reverse order cannot restore stale privileges", async () => {
    // Check A starts while the person is an admin and its response is held; the role is then removed and check B is
    // started. Each call has its own gate, and B's is released FIRST. Without serialization B would read [], commit it,
    // and A's older ["admin"] would land on top. With it, B never reads while A is in flight: it waits for A's commit and
    // uses it (inside the documented window), and the very next check after the window reads the removal.
    const { runtime, state, c, memory } = setup({ realSleep: true });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId);
    c.advance(BOUNDS.revalidateMs + 1);
    const gates = new Map<number, ReturnType<typeof deferred>>();
    const before = state.userinfoCalls;
    state.userinfoGate = (call) => {
      const g = deferred();
      gates.set(call - before, g);
      return g.promise;
    };
    const a = runtime.require(sessionId);
    await new Promise((r) => setTimeout(r, 20));
    state.roles = [];
    const b = runtime.require(sessionId);
    await new Promise((r) => setTimeout(r, 250));
    gates.get(2)?.release(); // B's response first, if B ever read
    await new Promise((r) => setTimeout(r, 20));
    gates.get(1)!.release();
    await Promise.all([a, b]);
    expect(state.userinfoMaxInFlight).toBe(1);
    expect(state.userinfoCalls - before).toBe(1);
    state.userinfoGate = undefined;
    const rec = await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() });
    if (rec.status !== "ok") throw new Error("session lost");
    c.advance(BOUNDS.revalidateMs + 1);
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });

  it("a concurrent token refresh and authorization check never overwrite the rotated refresh token", async () => {
    const { runtime, state, c, memory } = setup({ realSleep: true });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId);
    c.advance(600_000); // both due
    state.refreshDelayMs = 50;
    await Promise.all([runtime.require(sessionId), runtime.require(sessionId), runtime.state(sessionId)]);
    expect(state.refreshCalls).toBe(1);
    const rec = await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() });
    if (rec.status !== "ok") throw new Error("session lost");
    const lastRefresh = state.issued.filter((t) => t.startsWith("rt-")).at(-1);
    expect(rec.session.refreshToken).toBe(lastRefresh);
    expect(rec.session.authzCheckedAt).toBeGreaterThanOrEqual(c.now() - 1);
  });

  it("a session logged out while its check is in flight is not resurrected by the commit", async () => {
    const { runtime, state, c, memory } = setup({ realSleep: true });
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId);
    c.advance(BOUNDS.revalidateMs + 1);
    const gate = deferred();
    state.userinfoGate = () => gate.promise;
    const pending = runtime.current(sessionId);
    await new Promise((r) => setTimeout(r, 20));
    await runtime.logoutLocal(sessionId);
    gate.release();
    expect(await pending).toBeNull();
    expect((await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() })).status).toBe("missing");
  });

  it("store-write failure at commit: refused (RefreshOwnershipLostError), nothing served from the earlier data", async () => {
    let failUpdates = false;
    const { runtime, state, c } = setup({
      wrapStore: (s) => ({ ...s, update: async (...a) => (failUpdates ? false : s.update(...a)) }),
    });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    c.advance(BOUNDS.revalidateMs + 1);
    state.roles = [];
    failUpdates = true;
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(RefreshOwnershipLostError);
    failUpdates = false;
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });

  it("lease lost during the read: the result is not committed and the request is refused", async () => {
    let renewOk = true;
    // A 60 ms lease is renewed every 20 ms, so a read held for 200 ms needs several renewals.
    const { runtime, state, c, memory } = setup({
      realSleep: true,
      bounds: { ...BOUNDS, refreshLeaseMs: 60 },
      wrapStore: (s) => ({ ...s, renewRefresh: async (...a) => (renewOk ? s.renewRefresh(...a) : false) }),
    });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    c.advance(BOUNDS.revalidateMs + 1);
    state.roles = [];
    renewOk = false;
    const gate = deferred();
    state.userinfoGate = () => gate.promise;
    const pending = runtime.require(sessionId, { policy: "admin" });
    await new Promise((r) => setTimeout(r, 200));
    gate.release();
    await expect(pending).rejects.toBeInstanceOf(RefreshOwnershipLostError);
    const rec = await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() });
    if (rec.status !== "ok") throw new Error("session lost");
    expect((rec.session.authz as { roles: string[] }).roles).toEqual(["admin"]); // not committed ...
    state.userinfoGate = undefined;
    renewOk = true;
    // ... and not served either: the next request re-reads and the removal applies.
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });

  it("a lock that never frees up refuses the request (RefreshBusyError) rather than falling back to the stale record", async () => {
    const { runtime, c } = setup({
      wrapStore: (s) => ({ ...s, acquireRefresh: async () => null }),
    });
    const { sessionId } = await signIn(runtime);
    await expect(runtime.require(sessionId)).rejects.toBeInstanceOf(RefreshBusyError); // never loaded
    c.advance(1);
    await expect(runtime.state(sessionId)).rejects.toBeInstanceOf(RefreshBusyError);
  });

  it("the per-request liveness hook still runs on EVERY resolution, also between authorization checks", async () => {
    let liveness = 0;
    const { runtime, state, c } = setup({
      hooks: {
        refreshAuthorization: async ({ claims }) => ({ roles: rolesClaim(claims) }),
        revalidate: async () => {
          liveness++;
          return { active: true };
        },
      },
    });
    const { sessionId } = await signIn(runtime);
    for (let i = 0; i < 5; i++) {
      await runtime.require(sessionId);
      c.advance(1000);
    }
    expect(liveness).toBe(5);
    expect(state.userinfoCalls).toBe(1);
  });

  it("backward compatible: without the hook there is no authz, no extra userinfo call, and the liveness check keeps its old cadence", async () => {
    const { runtime, state, c } = setup({ hooks: {} });
    const { sessionId } = await signIn(runtime);
    const h = await runtime.require(sessionId);
    expect(h.view.authz).toBeUndefined();
    expect(state.userinfoCalls).toBe(0);
    c.advance(BOUNDS.revalidateMs + 1);
    await runtime.require(sessionId);
    expect(state.userinfoCalls).toBe(1);
  });
});

describe("unit: AUTH-P1-R02 F1, authorization that expires while it is being refreshed is never served", () => {
  // A long lease (120 s) keeps the lock valid through the simulated delays, so these tests isolate freshness from lock expiry.
  const LONG_LEASE = { ...BOUNDS, refreshLeaseMs: 120_000 };
  const roles = (claims: ProviderClaims) => ({ roles: rolesClaim(claims) });
  const byRole = async (session: SessionView, policy: string) =>
    policy === "access" || rolesOf(session).includes(policy);

  async function expectNothingServed(runtime: ReturnType<typeof setup>["runtime"], sessionId: string) {
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toMatchObject({
      code: "authorization_unavailable",
      reason: "expired_during_refresh",
    });
  }

  it("a mapping that takes longer than revalidateMs while the role is removed: the captured roles are refused by require(), current() and state(); the session is kept; the next read applies the removal", async () => {
    let slow = false;
    const ctx: { c?: ReturnType<typeof clock>; state?: ReturnType<typeof fakeOidc>["state"] } = {};
    const { runtime, state, c, memory } = setup({
      bounds: LONG_LEASE,
      hooks: {
        refreshAuthorization: async ({ claims }) => {
          const captured = roles(claims); // the provider's answer: still ["admin"]
          if (slow) {
            ctx.state!.roles = []; // the role is removed at the provider meanwhile
            ctx.c!.advance(61_000); // 61 s of asynchronous mapping work
          }
          return captured;
        },
        authorize: byRole,
      },
    });
    Object.assign(ctx, { c, state });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    c.advance(BOUNDS.revalidateMs + 1);
    slow = true;
    await expectNothingServed(runtime, sessionId);
    slow = true;
    c.advance(1);
    await expect(runtime.current(sessionId)).rejects.toBeInstanceOf(AuthorizationUnavailableError);
    slow = true;
    await expect(runtime.state(sessionId)).rejects.toBeInstanceOf(AuthorizationUnavailableError);
    // The record still holds the earlier (expired) data and is unchanged by the refused reads.
    const rec = await memory.get(sessionId, { touch: false, idleMs: null, now: c.now() });
    expect(rec.status).toBe("ok");
    slow = false;
    state.roles = [];
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
    await expect(runtime.require(sessionId)).resolves.toBeTruthy();
  });

  it("a provider answer delayed past revalidateMs is refused the same way", async () => {
    const { runtime, state, c } = setup({ bounds: LONG_LEASE });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    c.advance(BOUNDS.revalidateMs + 1);
    state.userinfoGate = async () => {
      // The answer is ["admin"] (captured before the gate); it arrives 61 s later.
      state.roles = [];
      c.advance(61_000);
    };
    await expectNothingServed(runtime, sessionId);
    state.userinfoGate = undefined;
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });

  it("delayed processing AFTER a successful refresh (the per-request liveness hook) cannot carry expired data to authorize", async () => {
    let slowLiveness = false;
    const ctx: { c?: ReturnType<typeof clock> } = {};
    const { runtime, state, c } = setup({
      bounds: LONG_LEASE,
      hooks: {
        refreshAuthorization: async ({ claims }) => roles(claims),
        authorize: byRole,
        revalidate: async () => {
          if (slowLiveness) ctx.c!.advance(61_000);
          return { active: true };
        },
      },
    });
    ctx.c = c;
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId, { policy: "admin" });
    c.advance(BOUNDS.revalidateMs + 1);
    // This request's read answers ["admin"] inside the window; the app's per-request hook then takes 61 s.
    slowLiveness = true;
    await expectNothingServed(runtime, sessionId);
    slowLiveness = false;
    state.roles = [];
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });

  it("a waiter that received a committed result does not use it once the wait made it older than the window", async () => {
    const { runtime, state, c } = setup({ bounds: LONG_LEASE, realSleep: true });
    state.roles = ["admin"];
    const { sessionId } = await signIn(runtime);
    await runtime.require(sessionId);
    c.advance(BOUNDS.revalidateMs + 1);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    state.userinfoGate = () => held;
    const first = runtime.require(sessionId, { policy: "admin" });
    await new Promise((r) => setTimeout(r, 20));
    const waiter = runtime.require(sessionId, { policy: "admin" });
    await new Promise((r) => setTimeout(r, 150));
    release();
    await first; // the first request is served inside the window
    // The waiter wakes up only after the clock has moved past the window of the result it is about to use.
    c.advance(BOUNDS.revalidateMs + 1);
    state.userinfoGate = undefined;
    state.roles = [];
    // It must not be served the earlier ["admin"]: it reads again and gets the current answer.
    await expect(waiter).rejects.toBeInstanceOf(ProfileDeniedError);
    await expect(runtime.require(sessionId, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });
});

describe("unit: AUTH-P1-R03 F1, freshness holds across asynchronous policy evaluation", () => {
  const LONG_LEASE = { ...BOUNDS, refreshLeaseMs: 120_000 };

  /**
   * A runtime whose `authorize` hook can be made slow for one policy: while it "works" for 61 s, the role is removed
   * at the provider. Every other policy answers from `view.authz` as usual.
   */
  function slowPolicy() {
    const slow = { policy: undefined as string | undefined };
    const ctx: { c?: ReturnType<typeof clock>; state?: ReturnType<typeof fakeOidc>["state"] } = {};
    const t = setup({
      bounds: LONG_LEASE,
      hooks: {
        refreshAuthorization: async ({ claims }) => ({ roles: rolesClaim(claims) }),
        authorize: async (session, policy) => {
          if (slow.policy === policy) {
            slow.policy = undefined; // slow once
            ctx.state!.roles = [];
            ctx.c!.advance(61_000);
          }
          return policy === "access" || rolesOf(session).includes(policy);
        },
      },
    });
    Object.assign(ctx, { c: t.c, state: t.state });
    return { ...t, slow };
  }

  async function signedInAdmin(t: ReturnType<typeof slowPolicy>) {
    t.state.roles = ["tester", "admin"];
    const { sessionId } = await signIn(t.runtime);
    await t.runtime.require(sessionId, { policy: "admin" }); // loads authz
    return sessionId;
  }

  it("require(): a slow access policy before the admin policy does not let admin be evaluated on expired authz", async () => {
    const t = slowPolicy();
    const id = await signedInAdmin(t);
    t.slow.policy = "access";
    await expect(t.runtime.require(id, { policy: "admin" })).rejects.toMatchObject({
      code: "authorization_unavailable",
      reason: "expired_during_evaluation",
    });
    // Session kept; the next request reads the provider's current roles.
    await expect(t.runtime.require(id, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
    await expect(t.runtime.require(id, { policy: "tester" })).rejects.toBeInstanceOf(ProfileDeniedError);
    await expect(t.runtime.require(id)).resolves.toBeTruthy();
  });

  it("require(): a slow FINAL admin policy cannot return a grant made on expired authz", async () => {
    const t = slowPolicy();
    const id = await signedInAdmin(t);
    t.slow.policy = "admin";
    await expect(t.runtime.require(id, { policy: "admin" })).rejects.toMatchObject({
      code: "authorization_unavailable",
    });
    await expect(t.runtime.require(id, { policy: "admin" })).rejects.toBeInstanceOf(ProfileDeniedError);
  });

  it("state(): a slow policy among several gives no positive state from expired authz (access first, then each policy)", async () => {
    for (const which of ["access", "tester", "admin"]) {
      const t = slowPolicy();
      const id = await signedInAdmin(t);
      t.slow.policy = which;
      await expect(t.runtime.state(id), `slow ${which}`).rejects.toMatchObject({ code: "authorization_unavailable" });
      // Recovery: the current roles (none) apply; the session itself is fine.
      const st = await t.runtime.state(id);
      expect(st, `after slow ${which}`).toMatchObject({
        status: "active",
        authorized: { tester: false, admin: false },
      });
    }
  });

  it("a fast policy evaluation is unaffected (no extra provider calls, the grant stands)", async () => {
    const t = slowPolicy();
    const id = await signedInAdmin(t);
    const calls = t.state.userinfoCalls;
    await expect(t.runtime.require(id, { policy: "admin" })).resolves.toBeTruthy();
    expect((await t.runtime.state(id)).authorized).toEqual({ tester: true, admin: true });
    expect(t.state.userinfoCalls).toBe(calls);
  });
});
