# @asafarim/app-auth

Self-contained, same-origin authentication for one app. Registration and sign-in with e-mail codes, passkeys for the
app's own domain, sessions, rate limits and audit, with Fetch-API handlers, a Next.js adapter and React components.

**Every installation is independent.** Accounts, codes, passkeys and sessions live in the consuming app's own database;
codes go out through the app's own mail server. No identity service, no redirect, no other domain. Installing it in a
second app gives that app its own separate accounts. Design: asafarim-docs
`ventures/asafarim-os/specs/reusable-auth-same-origin-correction-design.md`.

## Installing from another repository

Until registry publication, consume the packed artifacts. `@asafarim/app-auth` depends on `@asafarim/smtp` (also
private), so vendor both tarballs and map the dependency:

```jsonc
// the app's package.json
"@asafarim/app-auth": "file:../../vendor/asafarim-app-auth-0.5.0.tgz"
// the workspace root (pnpm)
"pnpm": { "overrides": { "@asafarim/smtp": "file:vendor/asafarim-smtp-0.1.0.tgz" } }
```

## Install in an app (Next.js)

```ts
// lib/auth.ts (server only)
import pg from "pg";
import { createAppAuth, smtpMailer } from "@asafarim/app-auth/server";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
export const auth = createAppAuth({
  origin: "https://testora.cloud", // the app's own origin (also the passkey origin)
  appName: "Testora",
  db: pool,
  secret: process.env.APP_AUTH_SECRET!, // ≥ 32 characters, encrypted env
  mailer: smtpMailer({
    host,
    port: 587,
    security: "starttls",
    user,
    password,
    from: "Testora <no-reply@testora.cloud>",
    heloName: "testora.cloud",
  }),
  trustProxy: true, // behind Caddy
});
```

```ts
// the app's migrator, before start
import { migrate } from "@asafarim/app-auth/migrations";
await migrate(pool);

// app/api/auth/[...auth]/route.ts
import { routeHandlers } from "@asafarim/app-auth/next";
export const { GET, POST } = routeHandlers(auth);

// any server component or route handler
import { currentUser } from "@asafarim/app-auth/next";
const user = await currentUser(auth); // { id, email, fresh, method, passkeyCheckedAt } | null
// a request the person did not make (a prefetch, polling): check the session without keeping it alive
const quiet = await currentUser(auth, { touch: false });
```

A lookup counts as activity by default: it restarts the session's idle clock (at most every 5 minutes). With
`{ touch: false }` (on `currentUser`, `currentEnrolment`, `userFromRequest`, `userFromToken`, `enrolmentFromRequest`,
`enrolmentFromToken`) the session is still checked, idle limit included, but that lookup never keeps it alive. The
package's own routes always count as activity.

```tsx
// app/login/page.tsx, app/register/page.tsx, app/account/security/page.tsx (client components)
import { SignIn, Register, Passkeys, SignOut } from "@asafarim/app-auth/react";
<SignIn locale="en" returnTo="/runs" />
<Register />
<Passkeys />
<SignOut everywhere />
```

The components are unstyled; style the `app-auth-…` classes in the app.

### Your own code e-mail

`mailer` is any `{ send(message) }`. Besides the ready plain-text `subject` and `text`, the message carries `code`,
`kind` (`signin` or `register`), `locale` and `expiresInMinutes`, so an app can render the e-mail with its own template
or put it on its own mail queue (an outbox) rather than talk SMTP from the request. A `send` that resolves counts as
sent (the daily budget); one that throws gives every address `mail_unavailable` for a minute.

## Passkey-only sign-in (a back-office)

For staff tools, where an e-mail code alone must not open the app (0.5.0):

```ts
export const auth = createAppAuth({
  // …as above
  signIn: "passkey",
  allowSignup: false, // invite-only: accounts come from createAdmin(db).createUser(...)
  session: { absoluteMinutes: 480, idleMinutes: 30, freshMinutes: 10 },
  onSecurityEvent: async (e) => audit(e), // passkey.added / passkey.removed, into the app's own audit trail
});
```

- **Sign-in needs a passkey.** An e-mail code goes only to an active account that has **no** passkey yet (a new
  member, or after `resetUser`). Its session is an **enrolment session**: for 15 minutes it can add one passkey and
  sign out, nothing else. `userFromRequest`/`currentUser` return `null` for it; `enrolmentFromRequest` /
  `currentEnrolment` return it. Once the passkey is added the enrolment session ends and the person signs in with it.
  Every address still gets the same answer to `email/start`.
- **Fresh** means a passkey check within `freshMinutes`: the passkey sign-in itself, or a step-up with
  `POST /passkey/confirm/*` (`confirmPasskey()` in `./react`). A code session is never fresh. Use `user.fresh` (or
  `user.passkeyCheckedAt`) to guard sensitive actions.
- A user always keeps at least one passkey (`last_passkey`). Lost all of them: an admin runs `resetUser`.
- `<SignIn passkeyOnly />` shows the passkey button and a link to set one up with an e-mail code.

### Administration (`./admin`)

```ts
import { createAdmin } from "@asafarim/app-auth/admin";
const admin = createAdmin(pool);
await admin.createUser({ email, id? });   // invite; `id` keeps an id from another system
await admin.importPasskey({ userId, credentialId, publicKey /* COSE bytes */, counter, transports, … }); // migration
await admin.resetUser(userId);           // deletes passkeys, ends sessions, voids codes
await admin.setDisabled(userId, true);    // and ends sessions
```

Server-side only, never over HTTP. It needs only the database, so a migrator can use it. A passkey imported from another
library keeps working when the app's origin (the RP ID) is the same.

### Security events

`onSecurityEvent` receives `{ type: "passkey.added", userId, passkeyId, enrolment }` and
`{ type: "passkey.removed", userId, passkeyId }` (never a credential id or key). It is awaited: an added passkey whose
event throws is deleted again and the request fails (503); for a removal the event runs first, and nothing is deleted
if it throws. So the app's audit trail never misses a factor change.

## Endpoints (under `basePath`, default `/api/auth`)

| Method | Route                                                   |                                                                                             |
| ------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| GET    | `/session`                                              | `{ user: { id, email, fresh, method, passkeyCheckedAt } \| null, enrolment? }`              |
| POST   | `/email/start`                                          | `{ email, intent: "signin" \| "register", locale? }` → 202, always the same for any address |
| POST   | `/email/verify`                                         | `{ code, returnTo? }` → session cookie                                                      |
| POST   | `/passkey/login/options`, `/passkey/login/verify`       | passkey sign-in (discoverable credentials)                                                  |
| POST   | `/passkey/register/options`, `/passkey/register/verify` | add a passkey (fresh, or a first one in an enrolment session)                               |
| POST   | `/passkey/confirm/options`, `/passkey/confirm/verify`   | step-up: re-check one of the user's own passkeys on this session                            |
| GET    | `/passkeys`                                             | the user's passkeys                                                                         |
| POST   | `/passkeys/rename`, `/passkeys/delete`                  | delete needs a fresh session; passkey-only mode keeps the last one                          |
| POST   | `/logout`                                               | `{ everywhere?: boolean }`                                                                  |

Every POST must be same-origin (`Origin` equal to `origin`, or `Sec-Fetch-Site: same-origin`) and JSON.

## Security

- Codes: 6 digits from a CSPRNG, stored as HMAC-SHA-256, 10 minutes, single use, 5 attempts.
- Limits per address (1 per minute, 5 an hour, 20 a day) and per client IP (from the trusted proxy only). Set
  `trustProxy: true` behind Caddy: without it there is no per-IP limit.
- A global daily budget of code e-mails (`sendGlobalPerDay`). Only e-mails actually sent count; once it is spent,
  every request is refused alike until the next day.
- No account probing: `email/start` answers the same, in the same time, whether or not the address has an account.
  The code e-mail goes out after the response (`defer`); after a failed send, every address is told
  `mail_unavailable` for one minute.
- A new code doesn't void earlier ones (a stranger can't cancel the code its owner is typing); redeeming one voids the
  rest for that address.
- Passkeys: `@simplewebauthn/server`; RP ID and origin from config, never from the request; user verification required.
- Cookies: `__Host-` names, `HttpOnly`, `Secure`, `SameSite=Lax`, no `Domain`. Database rows hold only token hashes.
- Sessions: 30-day absolute and 7-day idle bounds by default (`session.*Days` or `session.*Minutes`), rotated at
  sign-in, revocable (here or everywhere). While the
  database is unreachable a session checked in the last 15 minutes stays valid; then it ends.
- No passwords, no external providers, no custom cryptography.

## Tables

`migrate()` creates `app_auth_users`, `app_auth_codes`, `app_auth_sessions`, `app_auth_passkeys`,
`app_auth_challenges`, `app_auth_limits`, `app_auth_audit` and `app_auth_migrations` in the app's database.

Retention: once an hour (in the background of a request) and on `auth.purge()`, expired codes and challenges, ended
sessions (a day after expiry or revocation), old limit windows and audit rows past `auditRetentionDays` (default 90)
are deleted. Users and passkeys are kept.
