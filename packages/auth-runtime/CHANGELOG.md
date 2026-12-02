# Changelog: @asafarim/auth-runtime

The package is private and not published to any registry. Versions follow semantic versioning so that the first
registry release, when one is approved, starts from an accurate history.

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
