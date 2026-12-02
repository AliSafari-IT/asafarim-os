/**
 * P1d (AUTH-P1-R03, R09): one bounded 60 s clock tolerance across the gates the runtime and its native adapter own.
 *
 * Which clock moves in each block:
 *  - "runtime" blocks: the fake adapter (helpers.ts) stamps tokens from the runtime's controlled clock, offset by the
 *    test, so a provider timestamp "ahead" is exactly an app clock behind the provider. Only the runtime clock exists.
 *  - "adapter / jose" blocks: real ES256 tokens from the stub provider; the adapter's `now` option is a FIXED clock the
 *    test chooses, and claims are set relative to it. jose sees only that clock.
 *  - "adapter / openid-client" blocks: openid-client always reads the wall clock; claims are set relative to the wall
 *    clock with margins of several seconds, so a second boundary ticking during the test cannot flip the outcome.
 * Auth.js's own path is in authjs-central.callback.test.ts.
 */
import { describe, expect, it } from "vitest";
import { CLOCK_TOLERANCE_SEC, effectiveAuthMs, isSessionFresh } from "../src/bounds.ts";
import {
  LogoutTokenInvalidError,
  SessionExpiredError,
  StepUpRequiredError,
  TokenValidationError,
} from "../src/errors.ts";
import { BACKCHANNEL_LOGOUT_EVENT, createOidcClient } from "../src/oidc.ts";
import { createSessionRuntime, type SessionRuntimeOptions } from "../src/session.ts";
import { createMemoryStore } from "../src/stores/memory.ts";
import type { SessionBounds } from "../src/types.ts";
import { BOUNDS, CLIENT_ID, ISSUER, ORIGIN, clock, containsAny, fakeOidc, signIn } from "./helpers.ts";
import { stubProvider } from "./stub-provider.ts";

const T0 = Date.UTC(2026, 10, 7, 10, 0, 0); // a whole second

function setup(
  o: { start?: number; bounds?: SessionBounds; expiresIn?: number; over?: Partial<SessionRuntimeOptions> } = {},
) {
  const c = clock(o.start ?? T0);
  const { client, state } = fakeOidc(c, { expiresIn: o.expiresIn ?? 3600 });
  const store = createMemoryStore({ clock: c.now });
  const audits: [string, Record<string, unknown>][] = [];
  const runtime = createSessionRuntime({
    oidc: client,
    store,
    flows: store,
    bounds: o.bounds ?? BOUNDS,
    origin: ORIGIN,
    deps: { now: c.now, sleep: async () => {}, audit: (e, d) => audits.push([e, d]) },
    ...o.over,
  } as SessionRuntimeOptions);
  const record = async (id: string) => {
    const r = await store.get(id, { touch: false, idleMs: null, now: c.now() });
    if (r.status !== "ok") throw new Error(`no record: ${r.status}`);
    return r.session;
  };
  const clockEvents = () => audits.filter(([e]) => e === "clock.future_claim" || e === "logout.rejected");
  return { c, state, store, runtime, audits, record, clockEvents };
}

describe("runtime: adopt() future-claim gate (60 s, inclusive)", () => {
  for (const claim of ["auth_time", "iat"] as const) {
    const ahead = (state: ReturnType<typeof fakeOidc>["state"], sec: number) => {
      if (claim === "auth_time") state.authAgeSec = -sec;
      else state.providerLagSec = -sec;
    };

    it(`${claim}: +60 s is accepted, +61 s refused (whole-second clock)`, async () => {
      const a = setup();
      ahead(a.state, 60);
      await expect(signIn(a.runtime)).resolves.toMatchObject({ sessionId: expect.any(String) });
      const b = setup();
      ahead(b.state, 61);
      const err = await signIn(b.runtime).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TokenValidationError);
      expect((err as TokenValidationError).reason).toBe("auth_time"); // public reason code unchanged
    });

    it(`${claim}: millisecond rounding: the claim is seconds, the app clock is ms`, async () => {
      // App at T0 + 500 ms. +60 s claim (second T0+60) is 59.5 s ahead: accepted. +61 s is 60.5 s ahead: refused.
      const a = setup({ start: T0 + 500 });
      ahead(a.state, 60);
      await expect(signIn(a.runtime)).resolves.toBeTruthy();
      const b = setup({ start: T0 + 500 });
      ahead(b.state, 61);
      await expect(signIn(b.runtime)).rejects.toBeInstanceOf(TokenValidationError);
      // App at T0 + 999 ms: the claim floor(T0/1000)+61 is 60.001 s ahead: refused.
      const c = setup({ start: T0 + 999 });
      ahead(c.state, 61);
      await expect(signIn(c.runtime)).rejects.toBeInstanceOf(TokenValidationError);
    });
  }

  it("a past iat of any age is accepted (an old ID token is openid-client's exp check, not this gate)", async () => {
    const a = setup();
    a.state.providerLagSec = 3000;
    await expect(signIn(a.runtime)).resolves.toBeTruthy();
  });
});

describe("runtime: absolute expiry is never more than absoluteMs after adoption (R09 a)", () => {
  it("past, present and future auth_time; raw auth_time is stored unchanged", async () => {
    for (const authAgeSec of [600, 0, -59]) {
      const { runtime, state, record, c } = setup();
      state.authAgeSec = authAgeSec;
      const { sessionId, maxAgeSec } = await signIn(runtime);
      const s = await record(sessionId);
      const raw = Math.floor(T0 / 1000) - authAgeSec;
      expect(s.authTime, `age ${authAgeSec}`).toBe(raw);
      expect(s.expiresAt, `age ${authAgeSec}`).toBe(Math.min(raw * 1000, c.now()) + BOUNDS.absoluteMs);
      expect(s.expiresAt - s.issuedAt).toBeLessThanOrEqual(BOUNDS.absoluteMs);
      expect(maxAgeSec).toBe(Math.floor((s.expiresAt - c.now()) / 1000));
    }
  });

  it("an authentication already older than absoluteMs is refused", async () => {
    const { runtime, state } = setup();
    state.authAgeSec = BOUNDS.absoluteMs / 1000 + 1;
    const err = await signIn(runtime).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionExpiredError);
    expect((err as SessionExpiredError).reason).toBe("absolute");
  });

  it("refresh and store updates keep the deadline; the session ends exactly at it", async () => {
    const { runtime, state, record, c } = setup({ expiresIn: 60, bounds: { ...BOUNDS, idleMs: null } });
    state.authAgeSec = -59;
    const { sessionId } = await signIn(runtime);
    const deadline = (await record(sessionId)).expiresAt;
    expect(deadline).toBe(T0 + BOUNDS.absoluteMs);
    for (let i = 0; i < 3; i++) {
      c.advance(55_000);
      expect(await runtime.current(sessionId)).not.toBeNull();
    }
    expect(state.refreshCalls).toBeGreaterThanOrEqual(3);
    expect((await record(sessionId)).expiresAt).toBe(deadline);
    c.set(deadline - 1);
    state.expiresIn = 100_000;
    expect(await runtime.current(sessionId)).not.toBeNull();
    c.set(deadline);
    expect(await runtime.current(sessionId)).toBeNull();
  });
});

describe("runtime: stored-session freshness is anchored at adoption (R09 F1)", () => {
  it("a future auth_time does not restart the fresh window: fresh at adoption + freshMs, not 1 ms after", async () => {
    const { runtime, state, c } = setup({ expiresIn: 60, bounds: { ...BOUNDS, idleMs: null } });
    state.authAgeSec = -59;
    const { sessionId } = await signIn(runtime);
    // Through refresh/revalidation: the access token (60 s) is renewed several times before freshMs (300 s) ends.
    while (c.now() < T0 + BOUNDS.freshMs - 50_000) {
      c.advance(50_000);
      expect((await runtime.state(sessionId)).fresh).toBe(true);
    }
    expect(state.refreshCalls).toBeGreaterThan(0);
    c.set(T0 + BOUNDS.freshMs);
    expect((await runtime.state(sessionId)).fresh).toBe(true);
    expect((await runtime.require(sessionId, { fresh: true })).fresh).toBe(true);
    expect((await runtime.current(sessionId))?.fresh).toBe(true);
    c.set(T0 + BOUNDS.freshMs + 1);
    expect((await runtime.state(sessionId)).fresh).toBe(false);
    expect((await runtime.current(sessionId))?.fresh).toBe(false);
    await expect(runtime.require(sessionId, { fresh: true })).rejects.toBeInstanceOf(StepUpRequiredError);
    // The F1 counter-example: with "future counts as age 0 on every read" this would still have been fresh.
    c.set(T0 + BOUNDS.freshMs + 30_000);
    expect((await runtime.state(sessionId)).fresh).toBe(false);
  });

  it("a past auth_time keeps its exact bound (no tolerance on the past side)", async () => {
    const { runtime, state, c } = setup();
    state.authAgeSec = 100;
    const { sessionId } = await signIn(runtime);
    c.set(T0 + BOUNDS.freshMs - 100_000);
    expect((await runtime.state(sessionId)).fresh).toBe(true);
    c.advance(1);
    expect((await runtime.state(sessionId)).fresh).toBe(false);
  });

  it("an old SSO authentication is never fresh, and the step-up callback still refuses it", async () => {
    const { runtime, state } = setup();
    state.authAgeSec = BOUNDS.freshMs / 1000 + 30; // inside openid-client's max_age tolerance, outside freshMs
    await expect(signIn(runtime, { fresh: true })).rejects.toBeInstanceOf(StepUpRequiredError);
    const plain = await signIn(runtime);
    expect((await runtime.state(plain.sessionId)).fresh).toBe(false);
  });

  it("step-up callback: a future auth_time up to +60 s is fresh; beyond is refused", async () => {
    const a = setup();
    a.state.authAgeSec = -60;
    const ok = await signIn(a.runtime, { fresh: true });
    expect((await a.runtime.state(ok.sessionId)).fresh).toBe(true);
    const b = setup();
    b.state.authAgeSec = -61;
    await expect(signIn(b.runtime, { fresh: true })).rejects.toThrow(); // step-up refused before adopt
  });

  it("existing records need no schema change: the anchor is min(authTime, issuedAt); an out-of-tolerance raw value is invalid", () => {
    const adopted = T0;
    expect(effectiveAuthMs(T0 / 1000 - 10, adopted)).toBe(T0 - 10_000);
    expect(effectiveAuthMs(T0 / 1000 + 30, adopted)).toBe(T0);
    expect(effectiveAuthMs(T0 / 1000 + CLOCK_TOLERANCE_SEC, adopted)).toBe(T0);
    expect(effectiveAuthMs(T0 / 1000 + CLOCK_TOLERANCE_SEC + 1, adopted)).toBeUndefined(); // clamping must not hide it
    for (const bad of [Number.NaN, 0, -1, Infinity]) expect(effectiveAuthMs(bad, adopted)).toBeUndefined();
    expect(isSessionFresh({ authTime: T0 / 1000 + 61, issuedAt: T0 }, T0, BOUNDS.freshMs)).toBe(false);
    expect(isSessionFresh({ authTime: T0 / 1000 + 30, issuedAt: T0 }, T0 + BOUNDS.freshMs, BOUNDS.freshMs)).toBe(true);
    expect(isSessionFresh({ authTime: T0 / 1000 + 30, issuedAt: T0 }, T0 + BOUNDS.freshMs + 1, BOUNDS.freshMs)).toBe(
      false,
    );
    // The app clock moved far backwards after adoption: not fresh (never "negative age").
    expect(isSessionFresh({ authTime: T0 / 1000, issuedAt: T0 }, T0 - 61_000, BOUNDS.freshMs)).toBe(false);
  });
});

describe("runtime: diagnostics report verified future claims only (R09 F4)", () => {
  it("accepted and refused future claims: enum fields and a capped whole-second magnitude", async () => {
    const a = setup();
    a.state.authAgeSec = -30;
    await signIn(a.runtime);
    expect(a.clockEvents()).toEqual([
      ["clock.future_claim", { gate: "adopt", claim: "auth_time", outcome: "accepted", seconds: 30 }],
    ]);
    const b = setup();
    b.state.providerLagSec = -61;
    await signIn(b.runtime).catch(() => {});
    expect(b.clockEvents()).toEqual([
      ["clock.future_claim", { gate: "adopt", claim: "iat", outcome: "refused", seconds: 61 }],
    ]);
  });

  it("small skew (≤ 5 s), an old SSO auth_time and an old ID token iat are not reported as skew", async () => {
    for (const [field, v] of [
      ["authAgeSec", -5],
      ["authAgeSec", 3000],
      ["providerLagSec", 3000],
    ] as const) {
      const s = setup();
      s.state[field] = v;
      await signIn(s.runtime);
      expect(s.clockEvents(), `${field} ${v}`).toEqual([]);
    }
  });

  it("at most one event per gate/claim/outcome per 60 s, per runtime", async () => {
    const { runtime, state, c, clockEvents } = setup();
    state.authAgeSec = -20;
    await signIn(runtime);
    c.advance(30_000);
    await signIn(runtime);
    expect(clockEvents()).toHaveLength(1);
    c.advance(30_000);
    await signIn(runtime);
    expect(clockEvents()).toHaveLength(2);
    state.authAgeSec = -61; // a different outcome has its own budget
    await signIn(runtime).catch(() => {});
    await signIn(runtime).catch(() => {});
    expect(clockEvents()).toHaveLength(3);
  });

  it("logout: a verified future iat (accepted or refused) is reported; too-old, expired and invalid get a category only", async () => {
    const { runtime, state, c, clockEvents, audits } = setup();
    const t = Math.floor(c.now() / 1000);
    // Accepted, 30 s ahead.
    state.logoutToken = { jti: "j1", iat: t + 30, sid: "sid-1" };
    await runtime.backchannelLogout("valid-logout-token");
    // Delayed delivery (old but within the window): not skew.
    state.logoutToken = { jti: "j2", iat: t - 170, sid: "sid-1" };
    await runtime.backchannelLogout("valid-logout-token");
    // Refusals, as the native adapter reports them.
    const errors = [
      new LogoutTokenInvalidError({ category: "future_iat", aheadSeconds: 61 }),
      new LogoutTokenInvalidError({ category: "too_old" }),
      new LogoutTokenInvalidError({ category: "expired" }),
      new LogoutTokenInvalidError({ category: "not_yet_valid" }),
      new LogoutTokenInvalidError({ category: "invalid" }),
      new LogoutTokenInvalidError(), // an adapter that gives no timing
    ];
    for (const e of errors) {
      const r = createSessionRuntime({
        oidc: { ...fakeOidc(c).client, validateLogoutToken: async () => Promise.reject(e) },
        store: createMemoryStore({ clock: c.now }),
        flows: createMemoryStore({ clock: c.now }),
        bounds: BOUNDS,
        origin: ORIGIN,
        deps: { now: c.now, audit: (ev, d) => audits.push([ev, d]) },
      });
      await expect(r.backchannelLogout("x")).rejects.toBe(e);
    }
    expect(clockEvents()).toEqual([
      ["clock.future_claim", { gate: "logout", claim: "iat", outcome: "accepted", seconds: 30 }],
      ["clock.future_claim", { gate: "logout", claim: "iat", outcome: "refused", seconds: 61 }],
      ["logout.rejected", { category: "too_old" }],
      ["logout.rejected", { category: "expired" }],
      ["logout.rejected", { category: "not_yet_valid" }],
      ["logout.rejected", { category: "invalid" }],
      ["logout.rejected", { category: "invalid" }],
    ]);
  });

  it("logout rejections are rate limited per category; garbage cannot flood the audit sink", async () => {
    const { c, audits } = setup();
    const r = createSessionRuntime({
      oidc: { ...fakeOidc(c).client, validateLogoutToken: async () => Promise.reject(new LogoutTokenInvalidError()) },
      store: createMemoryStore({ clock: c.now }),
      flows: createMemoryStore({ clock: c.now }),
      bounds: BOUNDS,
      origin: ORIGIN,
      deps: { now: c.now, audit: (ev, d) => audits.push([ev, d]) },
    });
    for (let i = 0; i < 50; i++) await r.backchannelLogout("garbage").catch(() => {});
    expect(audits.filter(([e]) => e === "logout.rejected")).toHaveLength(1);
    c.advance(60_000);
    await r.backchannelLogout("garbage").catch(() => {});
    expect(audits.filter(([e]) => e === "logout.rejected")).toHaveLength(2);
  });

  it("no identifying value in any diagnostic; error timing is not serialized", async () => {
    const { runtime, state, audits } = setup();
    state.authAgeSec = -30;
    state.sub = "subject-secret-1";
    state.sid = "sid-secret-1";
    await signIn(runtime);
    state.logoutToken = { jti: "jti-secret-1", iat: Math.floor(T0 / 1000) + 40, sid: "sid-secret-1" };
    await runtime.backchannelLogout("valid-logout-token");
    const diag = JSON.stringify(audits.filter(([e]) => e.startsWith("clock.") || e.startsWith("logout.rejected")));
    expect(
      containsAny(diag, ["subject-secret-1", "sid-secret-1", "jti-secret-1", "person@example.test", "at-", "rt-"]),
    ).toBe(undefined);
    const e = new LogoutTokenInvalidError({ category: "future_iat", aheadSeconds: 61 });
    expect(JSON.stringify(e)).not.toContain("future_iat");
    expect(Object.keys(e)).not.toContain("timing");
    expect(e.toJSON()).toEqual({ name: "LogoutTokenInvalidError", code: "logout_token_invalid", status: 400 });
  });
});

// ---- the native adapter -----------------------------------------------------------------------------------------------

const event = { [BACKCHANNEL_LOGOUT_EVENT]: {} };

async function adapter(nowMs?: number) {
  const p = await stubProvider();
  const client = createOidcClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    redirectUri: `${ORIGIN}/auth/callback`,
    fetch: p.fetch,
    ...(nowMs !== undefined ? { now: () => nowMs } : {}),
  });
  return { p, client };
}

describe("adapter / jose: back-channel logout token (G5) with a controlled clock", () => {
  const NOW = Math.floor(Date.now() / 1000) * 1000;
  const n = NOW / 1000;
  async function check(claims: Record<string, unknown>, o: { key?: "evil" } = {}) {
    const { client, p } = await adapter(NOW);
    const token = await p.sign({ jti: "jti-1", sid: "sid-1", events: event, ...claims }, { typ: "logout+jwt", ...o });
    return client.validateLogoutToken(token).then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    );
  }
  const timing = (r: Awaited<ReturnType<typeof check>>) => {
    if (r.ok) throw new Error("accepted");
    expect(r.e).toBeInstanceOf(LogoutTokenInvalidError);
    return (r.e as LogoutTokenInvalidError).timing;
  };

  it("iat: +60 s accepted (inclusive), +61 s refused as a verified future iat", async () => {
    expect((await check({ iat: n + 60 })).ok).toBe(true);
    expect(timing(await check({ iat: n + 61 }))).toEqual({ category: "future_iat", aheadSeconds: 61 });
  });

  it("age: 180 s accepted (120 s setting + 60 s tolerance), 181 s refused as too old", async () => {
    expect((await check({ iat: n - 180 })).ok).toBe(true);
    expect(timing(await check({ iat: n - 181 }))).toEqual({ category: "too_old" });
  });

  it("exp (exclusive) and nbf at the tolerance boundary", async () => {
    expect((await check({ iat: n - 10, exp: n - 59 })).ok).toBe(true);
    expect(timing(await check({ iat: n - 10, exp: n - 60 }))).toEqual({ category: "expired" });
    expect((await check({ iat: n, nbf: n + 60 })).ok).toBe(true);
    expect(timing(await check({ iat: n, nbf: n + 61 }))).toEqual({ category: "not_yet_valid" });
  });

  it("an unverified token never contributes its claim values: a bad signature with a future iat is just 'invalid'", async () => {
    expect(timing(await check({ iat: n + 600 }, { key: "evil" }))).toEqual({ category: "invalid" });
    expect(timing(await check({ iat: n, nonce: "x" }))).toEqual({ category: "invalid" });
  });

  it("issuer, audience, event, nonce and replay-relevant checks still apply inside the tolerance", async () => {
    for (const claims of [
      { iat: n + 30, iss: "https://evil.example" },
      { iat: n + 30, aud: "someone-else" },
      { iat: n + 30, events: undefined },
      { iat: n + 30, jti: undefined },
      { iat: n + 30, nonce: "n" },
    ])
      expect((await check(claims)).ok, JSON.stringify(claims)).toBe(false);
  });

  it("the default clock is the wall clock: a fresh token is accepted, one 13 min old is refused", async () => {
    const { client, p } = await adapter();
    const fresh = await p.sign({ jti: "a", sid: "s", events: event }, { typ: "logout+jwt" });
    await expect(client.validateLogoutToken(fresh)).resolves.toMatchObject({ jti: "a" });
    const old = await p.sign({ jti: "b", sid: "s", events: event, iat: p.now() - 13 * 60 }, { typ: "logout+jwt" });
    await expect(client.validateLogoutToken(old)).rejects.toBeInstanceOf(LogoutTokenInvalidError);
  });
});

describe("adapter: code exchange ID-token checks", () => {
  async function exchange(claims: Record<string, unknown>, o: { nowMs?: number; maxAge?: number } = {}) {
    const { client, p } = await adapter(o.nowMs);
    const now = p.now();
    const idToken = await p.sign({
      sub: "sub-1",
      exp: now + 300,
      nonce: "the-nonce",
      auth_time: now - 5,
      sid: "sid-1",
      ...claims,
    });
    p.state.token = () => ({
      status: 200,
      body: { access_token: "access-token-abcdef", token_type: "Bearer", expires_in: 600, id_token: idToken },
    });
    const u = new URL(`${ORIGIN}/auth/callback`);
    u.searchParams.set("code", "c");
    u.searchParams.set("state", "the-state");
    return client
      .exchange(u, {
        state: "the-state",
        nonce: "the-nonce",
        verifier: "v".repeat(43),
        ...(o.maxAge ? { maxAge: o.maxAge } : {}),
      })
      .then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      );
  }

  // G2: our own jose signature check, isolated by moving ONLY the adapter clock (openid-client stays on the wall clock,
  // where the token is valid). Restoring its old 5 s tolerance makes the "59 s" cases fail.
  it("G2 (jose, adapter clock): exp exclusive at +60 s past it, nbf inclusive at 60 s before it", async () => {
    const wall = Math.floor(Date.now() / 1000);
    const exp = wall + 1000;
    expect((await exchange({ exp }, { nowMs: (exp + 59) * 1000 })).ok).toBe(true);
    const late = await exchange({ exp }, { nowMs: (exp + 60) * 1000 });
    expect(late.ok).toBe(false);
    expect((late as { e: unknown }).e).toBeInstanceOf(TokenValidationError);
    const nbf = wall - 5;
    expect((await exchange({ nbf }, { nowMs: (nbf - 60) * 1000 })).ok).toBe(true);
    expect((await exchange({ nbf }, { nowMs: (nbf - 61) * 1000 })).ok).toBe(false);
  });

  // G1: openid-client on the wall clock, with its tolerance raised from its default 30 s to 60 s. Margins of ≥ 5 s.
  it("G1 (openid-client, wall clock): exp 45 s past is accepted (refused at the 30 s default), 70 s past is refused", async () => {
    const wall = Math.floor(Date.now() / 1000);
    expect((await exchange({ exp: wall - 45, iat: wall - 400 })).ok).toBe(true);
    expect((await exchange({ exp: wall - 70, iat: wall - 400 })).ok).toBe(false);
  });

  it("G1: nbf 45 s ahead accepted, 70 s ahead refused", async () => {
    const wall = Math.floor(Date.now() / 1000);
    expect((await exchange({ nbf: wall + 45 }, { nowMs: (wall + 45) * 1000 })).ok).toBe(true);
    expect((await exchange({ nbf: wall + 70 }, { nowMs: (wall + 70) * 1000 })).ok).toBe(false);
  });

  it("G1: max_age with 60 s tolerance: 45 s beyond accepted by the adapter, 70 s beyond refused", async () => {
    const wall = Math.floor(Date.now() / 1000);
    expect((await exchange({ auth_time: wall - 300 - 45 }, { maxAge: 300 })).ok).toBe(true);
    expect((await exchange({ auth_time: wall - 300 - 70 }, { maxAge: 300 })).ok).toBe(false);
  });

  it("an accepted future iat (+59 s, wall) is passed on as issued; adopt() then applies its own gate", async () => {
    const wall = Math.floor(Date.now() / 1000);
    const r = await exchange({ iat: wall + 59 });
    expect(r.ok && r.v.issuedAt).toBe(wall + 59);
  });
});
