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
"@asafarim/app-auth": "file:../../vendor/asafarim-app-auth-0.4.0.tgz"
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
const user = await currentUser(auth); // { id, email, fresh } | null
```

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

## Endpoints (under `basePath`, default `/api/auth`)

| Method | Route                                                   |                                                                                             |
| ------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| GET    | `/session`                                              | `{ user: { id, email, fresh } \| null }`                                                    |
| POST   | `/email/start`                                          | `{ email, intent: "signin" \| "register", locale? }` → 202, always the same for any address |
| POST   | `/email/verify`                                         | `{ code, returnTo? }` → session cookie                                                      |
| POST   | `/passkey/login/options`, `/passkey/login/verify`       | passkey sign-in (discoverable credentials)                                                  |
| POST   | `/passkey/register/options`, `/passkey/register/verify` | add a passkey (signed in within 5 min)                                                      |
| GET    | `/passkeys`                                             | the user's passkeys                                                                         |
| POST   | `/passkeys/rename`, `/passkeys/delete`                  | delete needs a recent sign-in                                                               |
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
- Sessions: 30-day absolute and 7-day idle bounds, rotated at sign-in, revocable (here or everywhere). While the
  database is unreachable a session checked in the last 15 minutes stays valid; then it ends.
- No passwords, no external providers, no custom cryptography.

## Tables

`migrate()` creates `app_auth_users`, `app_auth_codes`, `app_auth_sessions`, `app_auth_passkeys`,
`app_auth_challenges`, `app_auth_limits`, `app_auth_audit` and `app_auth_migrations` in the app's database.

Retention: once an hour (in the background of a request) and on `auth.purge()`, expired codes and challenges, ended
sessions (a day after expiry or revocation), old limit windows and audit rows past `auditRetentionDays` (default 90)
are deleted. Users and passkeys are kept.
