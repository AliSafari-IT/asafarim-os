# Changelog

## 0.4.0

- `Mailer.send` also receives the code e-mail's content as fields: `code`, `kind` (`signin` or `register`),
  `locale` and `expiresInMinutes`, next to the ready-made `subject` and `text`. An app can render its own e-mail (its
  template and branding) or hand the message to its own mail queue instead of sending the package's plain text.
  Additive: `smtpMailer` and existing mailers are unchanged. First used by IGS-Pharma's storefront.

## 0.3.0

- `./grants` (#481): the app's own roles per user, in its own database (migration 2, `app_auth_grants`). Grant and
  revoke by the e-mail of an existing account, `rolesOf(userId)` limited to the configured roles, `list()`. Used by
  Knowledge; optional for any app.

## 0.2.0

Fixes from the #475 review, before any app uses the package in production:

- The global daily send budget counts only e-mails actually sent. Requests for addresses without an account no longer
  use it up, so anonymous requests can't lock everyone out of e-mail sign-in. A spent budget refuses every address
  alike.
- `email/start` takes the same time and gives the same answer for any address: the code e-mail goes out after the
  response (new `defer` option for serverless hosts), and after a failed send every address gets `mail_unavailable`
  for a minute.
- A new code no longer voids earlier ones; redeeming a code voids the rest for that address.
- Retention: `auth.purge()`, also run hourly, deletes expired codes (including those for unknown addresses),
  challenges, ended sessions, old limit windows and audit rows past `auditRetentionDays` (default 90).
- JSON bodies over 16 KiB are refused while reading, not after buffering them.
- A passkey's signature counter can't move backwards when two sign-ins race.

## 0.1.0

First release (#474): self-contained, same-origin authentication for one app. E-mail-code registration and sign-in,
passkeys for the app's own domain, sessions (absolute, idle and fresh bounds, sign out here or everywhere, a 15-minute
bound while the database is unreachable), rate limits, audit; `./server`, `./migrations`, `./next`, `./react`.
