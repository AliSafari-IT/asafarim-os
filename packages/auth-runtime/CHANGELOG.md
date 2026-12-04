# Changelog: @asafarim/auth-runtime

The package is private and not published to any registry. Versions follow semantic versioning so that the first
registry release, when one is approved, starts from an accurate history.

## 0.3.1

- **A framework's own request class through the forwarded-origin helpers (#455).** `withForwardedOrigin(request,
rebuild)` and `forwardedOrigin(handler, rebuild)` take an optional `rebuild(url, request)` that makes the request on
  the visitor's origin; new exported type `RebuildRequest`. Next.js routes pass
  `(url, request) => new NextRequest(url, request)`: next-auth reads `request.nextUrl` whenever AUTH_URL or NEXTAUTH_URL
  is set, and the plain `Request` built before answered 500 for every auth route once the forwarded origin differed.
  The module still imports no framework. Without `rebuild`, behaviour is unchanged (a plain `Request`). Additive.

## 0.3.0

- **Back-channel logout for Auth.js apps (P2b; AUTH-P2-R01 § 3).** New `centralBackchannelLogoutHandler(runtime)` in
  `/authjs-central`: a `Request → Response` route handler (Next.js route shape). Pass it the SAME runtime getter given to
  `centralAuthConfig`, so the revocation lands in the store, prefix and client the app's sessions use. Additive.
- **One HTTP contract for every adapter.** The plain Node adapter's back-channel endpoint now uses the same internal
  handler (`src/backchannel.ts`): POST only (405, `Allow: POST`, the fixed text "Method not allowed."), a form body of at
  most 16 KiB (413, declared or streamed), exactly one non-empty `logout_token` (400), 200 only after the store write,
  400 invalid or replayed, 429 refused by a budget, 503 for any retryable or other 5xx failure (including a runtime that
  cannot be created); `Cache-Control: no-store`; no reason in any body; the `auth.backchannel_failed` log entry keeps
  its `{ event, code? }` shape. The Node adapter's answers are unchanged.
- Unchanged: token validation, the replay guard, `sid`/`sub` revocation semantics, every bound, the store format and
  the supported rollback floor (0.2.0 at `cf20155`). A deployment that does not register the route with identity sees
  no behaviour change.

## 0.2.1

- **Bounded clock tolerance (P1d; AUTH-P1-R03, R09).** One fixed 60 s tolerance (internal `CLOCK_TOLERANCE_SEC`, not
  configurable) for the time gates the runtime and its native adapter own. Before, an app whose clock ran more than 5 s
  BEHIND identity's could not sign in, and a step-up looped.
  - `adopt()`: a verified `iat` or `auth_time` may be at most 60 s in the app's future (inclusive; was 5 s). Error class
    and reason code unchanged (`TokenValidationError("auth_time")`).
  - Absolute expiry: `min(auth_time, adoption time) + absoluteMs`, from one captured app timestamp. A future provider
    timestamp can no longer give an expiry more than `absoluteMs` after adoption on the app's clock. (This does not prove
    an exact lifetime since the real authentication under arbitrary clock offsets or later clock jumps.)
  - Freshness of a stored session is anchored at `min(auth_time, adoption time)`, so an accepted future `auth_time`
    cannot restart the fresh window on every read; refresh and revalidation never move the anchor. A raw `auth_time`
    more than 60 s after adoption is never fresh (clamping does not hide it). No schema change; the raw `auth_time` and
    `providerIssuedAt` are stored as before. `isFresh()` (one-off check) accepts a future value within 60 s as age 0;
    the past side is exact, so `freshMs` is not widened.
  - Native adapter: jose `clockTolerance` 60 s for the ID token's extra signature check (`exp`, `nbf`) and the
    back-channel logout token; openid-client's own tolerance raised from its 30 s default to 60 s (`exp`, `nbf`,
    `auth_time` + `max_age`) through its supported `clockTolerance` client option. **Security-relevant:** the logout
    token age setting stays 120 s, but the effective maximum accepted age is now 180 s, and its `iat` may be 60 s ahead.
    Issuer, audience, algorithm, `events`, the `nonce` ban, `jti` and the replay guard are unchanged.
  - New optional `OidcClientOptions.now` (default `Date.now`): the clock for the adapter's jose checks only;
    `createNodeAuth` passes `deps.now`. openid-client's checks always use the wall clock. Additive type change.
  - `/authjs-central`: Auth.js performs its own exchange and keeps its 30 s `exp`/`nbf` tolerance (an app BEHIND can be
    limited by `nbf`, one AHEAD by `exp` near expiry); the runtime's 60 s gate then applies to `iat` and `auth_time`. No
    universal 60 s guarantee across providers is claimed.
  - Diagnostics (bounded, rate-limited to one per kind per 60 s per runtime): `clock.future_claim`
    `{ gate: adopt|logout, claim: iat|auth_time, outcome: accepted|refused, seconds }` for VERIFIED future claims only
    (accepted ones when more than 5 s ahead); `logout.rejected { category: too_old|expired|not_yet_valid|invalid }`
    with no magnitude. An old `auth_time` (earlier SSO login) or an old logout token (delivery delay) is never reported as
    skew. `LogoutTokenInvalidError` carries optional, non-enumerable `timing` metadata; it is not in `toJSON()` or the
    HTTP response.
  - Unchanged: `revalidateMs`, `freshMs`, `absoluteMs`, `idleMs`, `refreshSkewMs`, logout cutoff comparisons, the
    store format and the supported rollback floor (0.2.0 at `cf20155`). Clock synchronisation stays an operational
    requirement.

## 0.2.0

- **Authorization from current provider claims (#443), opt-in.** New `hooks.refreshAuthorization({ claims, session })`
  maps the provider's CURRENT userinfo claims to app authorization data, stored as `view.authz`. It has its own
  freshness clock (`authzCheckedAt`): loaded before the first protected request and never served older than
  `revalidateMs`; a token refresh or liveness check does not advance it. Read and commit are serialized under the
  session's renewable lock (one read in flight per session; an older answer cannot land after a newer one; rotated
  tokens and logouts are respected). Outage: denied, session kept. Rejection: session ended. A mapping that throws:
  `AuthorizationUnavailableError` (503), session kept. Without the hook nothing changes.
- `rolesClaim(claims, name?)`: a role list claim, or `[]` when missing or malformed.
- `UserinfoResult.claims` (optional): every claim userinfo returned, `sub` checked.
- `/authjs-central`: `centralAuthConfig(opts, runtime, { exposeAuthorization })` shows the runtime's current `authz` on
  the session response and stops copying the ID token's roles into the cookie; `centralSessionView(runtime, token)` gives
  a proxy the same fresh view from a decoded token.
- Internal: the token refresh and the authorization refresh share one lock helper (`withSessionLock`).
- Review AUTH-P1-R02: authorization data that became older than `revalidateMs` while it was being refreshed (a slow
  provider, a slow mapping, or slow work after it) is refused with `AuthorizationUnavailableError("expired_during_refresh")`
  and not saved; the session is kept. `/authjs-central` now absorbs every retryable runtime error
  (`AuthorizationUnavailableError`, `RefreshBusyError`, `RefreshOwnershipLostError`, besides identity/store outages): the
  browser cookie is kept, no user is exposed, the session response says `AuthorizationUnavailable` or `SessionBusy`, and
  `centralAuth()` throws the matching typed error.
- Review AUTH-P1-R03: freshness also holds across the asynchronous `authorize` hook. The authorization data is checked
  before and after each policy evaluation and before `require()` returns a handle or `state()` a positive answer;
  expired: `AuthorizationUnavailableError("expired_during_evaluation")`, session kept.

## 0.1.4

- **Back-channel logout correctness (#444).** A logout token with a `sid` now revokes exactly that provider session,
  with no time comparison, and no longer also writes a subject-wide marker (which signed the person out of their other
  browsers). A token with only a `sub` revokes the subject's sessions whose ID token was issued at or before the token's
  `iat` (same second: revoked), compared on the provider's clock: sessions now keep `providerIssuedAt` (the ID token's
  `iat`, set at adoption, never changed by a refresh). The app's own clock no longer decides whether a logout applies,
  so clock skew between identity and the app cannot make a delivered logout be ignored.
- Records written before 0.1.4 have no `providerIssuedAt`: a subject-wide logout ends them (forced re-authentication);
  `sid` logouts are unaffected. The Redis store's per-record field `iat` is replaced by `piat`; old records stay
  readable.

## 0.1.3

- Package metadata only: `repository` (with `directory`), and this changelog shipped in the tarball. No code change.
- The built tarball is now proved outside the workspace (#441): `scripts/external-fixture.mjs` installs it with plain
  `npm` into a temporary directory with no OS checkout, imports and typechecks every subpath there, and
  `core/identity/test/auth-runtime.external.integration.test.ts` signs in through that installed copy against the real
  provider.

## 0.1.2

- Central sessions: bridge reloads, a null session and minified OIDC errors handled (#428).

## 0.1.1

- `/authjs-central`: the Auth.js adapter that adopts the OIDC result into a server-side session runtime (#424, #425).

## 0.1.0

- First version: OIDC client, session runtime, plain Node adapter, Auth.js adapter, memory and Redis stores (S2, #344).
