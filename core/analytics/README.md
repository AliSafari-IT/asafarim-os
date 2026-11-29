# Analytics (analytics.asafarim.site)

One place for the page-view counts of every ASafariM site and app: a self-hosted [Umami](https://umami.is) at
`https://analytics.asafarim.site`, on the same VPS as the rest of this stack. There is no code of ours here, only the
production env example; the pieces are:

| What                                                                                | Where                                                                |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Umami and its own Postgres (`os-analytics`, `os-analytics-db`, profile `analytics`) | `deploy/compose.prod.yml`                                            |
| The edge block for `analytics.asafarim.site`                                        | `sites/asafarim-os-analytics.caddy`                                  |
| Every website, with its **fixed** id                                                | `deploy/analytics/websites.json`                                     |
| First-run and every-deploy setup (admin login, team, websites, read-only account)   | `deploy/analytics/bootstrap.mjs`                                     |
| The secrets, generated                                                              | `deploy/analytics/new-env.mjs` → `core/analytics/.env.production`    |
| The summary page for `core.admin` holders                                           | Admin console, **Analytics** (`admin.asafarim.site/admin/analytics`) |

## Who sees what

- **The owner (super admin)** signs in at `https://analytics.asafarim.site` with `ANALYTICS_ADMIN_USERNAME` (an email
  address) and `ANALYTICS_ADMIN_PASSWORD`. That is Umami's own admin account: every website, every report, user
  management. Umami's free edition has no single sign-on, so it is a separate password. Two-factor authentication (Umami's
  profile settings) is supported, but while it is on a deploy can't add websites or update the read-only password:
  it says so in the deploy log and changes nothing (deploy/README.md, "analytics.asafarim.site").
- **The Admin console** reads with `os-admin-reader`, a **view-only** Umami account that is a view-only member of the
  `ASafariM.SITE` team. It can read the statistics of the team's websites and nothing else: it cannot create, change or
  delete anything, and cannot see users. Its password is `UMAMI_READER_PASSWORD` in the console's env.
- **Visitors' browsers** load `https://analytics.asafarim.site/script.js` and post to
  `https://analytics.asafarim.site/api/send`. Umami sets no cookie and stores no IP address.

## How it is turned on

Like Flow and Knowledge, nothing runs until the encrypted env is committed: see
[deploy/README.md, analytics.asafarim.site](../../deploy/README.md#analyticsasafarimsite) for the owner's steps.

On every full deploy with `core/analytics/.env.production.age`, `deploy/vps-deploy.sh` starts both containers, waits
for Umami's `/api/heartbeat`, then runs `bootstrap.mjs` inside `os-analytics`, and only then publishes
`analytics.asafarim.site`. On the very first start Umami has one account, `admin` / `umami`: the bootstrap renames it to
the owner's email with the generated password before the host is public, so the default login is never reachable.

## Adding a site or app

1. Add an entry to `deploy/analytics/websites.json`: a short `key`, a fresh v4 uuid as `id`, the display `name`, the
   public `domain`, and the repository. `node -e "console.log(crypto.randomUUID())"` makes the uuid.
2. Use the same id in that app's tracker (asafarim-platform: `UMAMI_WEBSITES` in `packages/ui/src/analytics.tsx`).
3. The next deploy of this repository creates the website; the Admin console's Analytics page lists it.
4. Update the privacy text of the site and `operations/analytics.md` in asafarim-docs.
