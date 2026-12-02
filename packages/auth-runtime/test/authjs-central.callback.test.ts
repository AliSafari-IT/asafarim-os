/**
 * P1d (AUTH-P1-R09 F3): the central adapter through Auth.js's REAL sign-in and code-callback path. `Auth()` from the
 * pinned @auth/core (0.41.3) runs csrf → signin (PKCE, state, nonce cookies) → callback, and performs the token
 * exchange and ID-token validation itself, against the stub provider (real ES256 signatures) through @auth/core's
 * PUBLIC `customFetch` provider option. No private dependency symbol is used.
 *
 * Clocks: every party reads the wall clock (Auth.js, the runtime, the stub signer); skew is expressed by the claims the
 * stub signs, relative to the wall clock, with margins of ≥ 5 s so a second boundary during the test cannot flip a case.
 *
 * Documented contract: Auth.js keeps its own 30 s tolerance for the exp / nbf checks it performs; the runtime's adopt()
 * then applies the 60 s future-claim gate to iat and auth_time. No universal 60 s guarantee across providers is claimed.
 */
import { Auth, customFetch, type AuthConfig } from "@auth/core";
import { describe, expect, it } from "vitest";
import { centralAuthConfig, centralSessionCookieName } from "../src/authjs-central.ts";
import { createSessionRuntime } from "../src/session.ts";
import { createMemoryStore } from "../src/stores/memory.ts";
import { BOUNDS, CLIENT_ID, ISSUER, ORIGIN, fakeOidc, clock } from "./helpers.ts";
import { stubProvider } from "./stub-provider.ts";

const SECRET = "s".repeat(48);
const COOKIE = centralSessionCookieName(CLIENT_ID);

async function setup() {
  const p = await stubProvider();
  // The runtime's own OIDC client is only used for refresh/userinfo later; adopt() checks the issuer against it.
  const { client } = fakeOidc(clock(Date.now()));
  const store = createMemoryStore();
  const audits: [string, Record<string, unknown>][] = [];
  const adopted: string[] = [];
  const runtime = createSessionRuntime({
    origin: ORIGIN,
    oidc: client,
    store: {
      ...store,
      create: async (id, s, o) => {
        adopted.push(id);
        return store.create(id, s, o);
      },
    },
    flows: store,
    bounds: { ...BOUNDS, idleMs: null },
    deps: { audit: (e, d) => audits.push([e, d]) },
  });
  const config = centralAuthConfig({ issuer: ISSUER, clientId: CLIENT_ID, secret: SECRET }, () => runtime);
  const authConfig = {
    ...config,
    providers: config.providers.map((pr) => ({ ...pr, [customFetch]: p.fetch })),
    basePath: "/api/auth",
    logger: { error: () => {}, warn: () => {}, debug: () => {} },
  } as unknown as AuthConfig;

  const jar = new Map<string, string>();
  const keep = (res: Response) => {
    for (const h of res.headers.getSetCookie()) {
      const [pair] = h.split(";");
      const i = pair!.indexOf("=");
      jar.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
    return res;
  };
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

  /** Run a whole sign-in; the stub signs an ID token with `claims` (relative to the wall clock) at the token endpoint. */
  async function signIn(claims: (now: number) => Record<string, unknown>) {
    const csrf = keep(await Auth(new Request(`${ORIGIN}/api/auth/csrf`), authConfig));
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };
    const started = keep(
      await Auth(
        new Request(`${ORIGIN}/api/auth/signin/asafarim`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookieHeader() },
          body: new URLSearchParams({ csrfToken, callbackUrl: `${ORIGIN}/` }),
        }),
        authConfig,
      ),
    );
    const location = new URL(started.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${ISSUER}/auth`);
    const nonce = location.searchParams.get("nonce")!;
    const state = location.searchParams.get("state")!;
    expect(nonce && state && location.searchParams.get("code_challenge")).toBeTruthy();

    const now = p.now();
    const idToken = await p.sign({
      sub: "subject-1",
      nonce,
      auth_time: now - 5,
      exp: now + 600,
      sid: "browser-1",
      ...claims(now),
    });
    p.state.token = () => ({
      status: 200,
      body: {
        access_token: "access-secret",
        token_type: "Bearer",
        expires_in: 600,
        refresh_token: "refresh-secret",
        id_token: idToken,
      },
    });
    const done = keep(
      await Auth(
        new Request(`${ORIGIN}/api/auth/callback/asafarim?code=the-code&state=${encodeURIComponent(state)}`, {
          headers: { cookie: cookieHeader() },
        }),
        authConfig,
      ),
    );
    const signedIn = done.headers
      .getSetCookie()
      .some((h) => h.startsWith(`${COOKIE}=`) && !h.startsWith(`${COOKIE}=;`));
    return {
      signedIn,
      location: done.headers.get("location"),
      tokenCalls: p.state.requests.filter((r) => r === "POST /token").length,
    };
  }
  return { signIn, adopted, audits };
}

describe("Auth.js code callback (real @auth/core path) with provider clock skew", () => {
  it("a normal sign-in goes through Auth.js's exchange and adopt(): session cookie, one runtime session", async () => {
    const s = await setup();
    const r = await s.signIn(() => ({}));
    expect(r.tokenCalls).toBe(1);
    expect(r.signedIn).toBe(true);
    expect(r.location).toBe(`${ORIGIN}/`);
    expect(s.adopted).toHaveLength(1);
  });

  it("future iat / auth_time: +55 s accepted (runtime 60 s gate), +70 s refused by adopt(), with a diagnostic", async () => {
    for (const claim of ["iat", "auth_time"] as const) {
      const ok = await setup();
      expect((await ok.signIn((n) => ({ [claim]: n + 55 }))).signedIn, `${claim} +55`).toBe(true);
      const bad = await setup();
      const r = await bad.signIn((n) => ({ [claim]: n + 70 }));
      expect(r.signedIn, `${claim} +70`).toBe(false);
      expect(r.tokenCalls).toBe(1); // Auth.js accepted the token; the runtime refused it
      expect(bad.adopted).toHaveLength(0);
      expect(bad.audits).toContainEqual([
        "clock.future_claim",
        expect.objectContaining({ gate: "adopt", claim, outcome: "refused" }),
      ]);
    }
  });

  it("Auth.js keeps its own 30 s for exp: 20 s past is accepted, 40 s past is refused before the runtime sees it", async () => {
    const ok = await setup();
    expect((await ok.signIn((n) => ({ iat: n - 600, exp: n - 20 }))).signedIn).toBe(true);
    const bad = await setup();
    expect((await bad.signIn((n) => ({ iat: n - 600, exp: n - 40 }))).signedIn).toBe(false);
    expect(bad.adopted).toHaveLength(0);
  });

  it("Auth.js keeps its own 30 s for nbf: 20 s ahead is accepted, 40 s ahead is refused (an app BEHIND can be limited by it)", async () => {
    const ok = await setup();
    expect((await ok.signIn((n) => ({ nbf: n + 20 }))).signedIn).toBe(true);
    const bad = await setup();
    expect((await bad.signIn((n) => ({ nbf: n + 40 }))).signedIn).toBe(false);
    expect(bad.adopted).toHaveLength(0);
  });
});
