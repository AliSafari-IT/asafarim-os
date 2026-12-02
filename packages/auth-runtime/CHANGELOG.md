# Changelog: @asafarim/auth-runtime

The package is private and not published to any registry. Versions follow semantic versioning so that the first
registry release, when one is approved, starts from an accurate history.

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
