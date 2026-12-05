# @asafarim/env-banner

A slim amber strip fixed along the bottom of every page of a **non-production copy** of an app (QA), so it can't be
mistaken for the live site. It says which copy this is and links to production. Production renders nothing.

- Shown only when the deployment sets `ASAFARIM_ENVIRONMENT=qa` (or `staging`). Unset or anything else: nothing.
- `ASAFARIM_PRODUCTION_URL=https://…` adds the link to the live site (https only); an app can pass its own default
  (`productionUrl` option).
- Also hidden when the app's own public origin is the production URL, so a copied env file can't label production.
- Server-rendered, no client script, styles included: no CSS import, no build step in the app.
- While it shows, `--asafarim-env-banner-height` is set on `:root` and `<body>` gets that much bottom padding. Other
  bottom-fixed elements and full-height layouts can add `var(--asafarim-env-banner-height, 0px)`.
- Light and dark (`data-theme`, `.dark`, or the system setting), shorter text on phones, hidden when printing.

```tsx
import { EnvironmentBanner, environmentBanner } from "@asafarim/env-banner";

const banner = environmentBanner(process.env, { appName: "ASafariM Knowledge", publicOrigin: publicOrigin() });
// at the end of <body>:
{
  banner ? <EnvironmentBanner {...banner} /> : null;
}
```

Read the env at request time (a dynamic layout), not at build time: QA and production run the same image.
