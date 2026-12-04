# T5 on staging (P3b legacy link through Hub)

The automated T5 spec (`t05-testora-link.spec.ts`, `@hub-link`) runs only inside the knowledge-identity harness,
against the harness's **own** loopback Hub (`http://localhost:4360`) and Testora. The harness hardcodes that Hub URL,
starts that Hub itself and sets `KIE2E_HUB_URL` for the spec, so setting `KIE2E_HUB_URL` does **not** select a deployed
Hub. Its fixtures also drop and recreate databases and write grant rows directly. Never point the harness or the spec
at staging or production.

Isolated CI evidence (two-app-e2e, pinned Hub and Testora commits) and staging evidence are separate. Staging T5 is
the manual procedure below. It needs an operator, and it must use a staging-only test account, never a production
account or production data.

## Operator setup (staging only)

1. Deploy Hub from the reviewed PR B commit to the **staging** Hub, and apply its `link_codes` migration
   (`prisma migrate deploy` on the staging platform database).
2. On the staging Hub set:
   - `HUB_LINK_CLIENTS=testora`
   - `HUB_LINK_CLIENT_SECRET_TESTORA=<new random secret, at least 32 characters>`
   - `HUB_LINK_CALLBACK_TESTORA=https://<staging Testora origin>/settings/account/link/callback`
     (without it Hub returns to the production callback, `https://testora.cloud/...`).
3. On the **staging** Testora (built from the reviewed #995 head) set:
   - `TESTORA_LEGACY_LINK_ENABLED=true`
   - `TESTORA_LINK_HUB_ORIGIN=https://<staging Hub origin>`
   - `TESTORA_LINK_CLIENT_SECRET=<the same secret as step 2>`
4. Create, on staging only: one Hub account with a **password** (the legacy account), two still-active Testora runs (A and B) owned by
   that legacy id, and a second identity account that holds a Testora `tester` grant (granted in Testora by an admin, or by
   `access:bootstrap` on the staging Testora database). A second identity account, for the "one account per legacy
   id" check, is also needed.

Production stays off: neither `HUB_LINK_CLIENTS` nor `TESTORA_LEGACY_LINK_ENABLED` is set there until the owner
activates it.

## Checks (by hand, in a fresh browser profile)

| #   | Step                                                                               | Expected                                                                                                          |
| --- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Signed in to Testora as the tester, cancel legacy-owned run A                      | 403 (not yours)                                                                                                   |
| 2   | Signed out of Hub: Settings, Account, "Link legacy account"                        | Hub's ordinary sign-in (no `reauth=1`: there is no session yet)                                                   |
| 3   | Sign in there with Google (if Google is configured on staging)                     | Back at Hub's link page, then sent to sign-in again with `reauth=1`; the Google button is hidden; no consent form |
| 4   | Sign in with the legacy account's password, then Allow                             | Back on Testora: "linked"                                                                                         |
| 5   | Cancel run A again                                                                 | 200                                                                                                               |
| 6   | Replay the callback URL from step 4                                                | `link=failed`; nothing changes                                                                                    |
| 7   | Signed in as the second identity account, link the same legacy account             | refused (already linked)                                                                                          |
| 8   | Unlink as the tester, then cancel legacy-owned run B (a fresh, still-active run)   | 403                                                                                                               |
| 9   | With a Hub session whose password sign-in is more than 5 minutes old, start a link | Hub's sign-in with `reauth=1`                                                                                     |

`reauth=1` appears only for an existing Hub session that is stale or came from Google; a signed-out browser first sees
Hub's ordinary sign-in.

Record only pass/fail, timestamps and the deployed commit SHAs. Do not record tokens, codes, ids, emails or other
personal data.
