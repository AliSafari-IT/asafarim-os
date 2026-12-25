# @asafarim/email-templates

E-mail templates for any ASafariM app. Each app gets:

- a **catalogue** of its automatic (system) mails, written in code: `welcome` after sign-up, `verify_email`,
  `order_shipped`… with the values each may hold (`{{name}}`, `{{link}}`, `{{code}}`), the ones it can never go
  without, and starter words in every language;
- an **admin screen** (React) where staff edit those mails, switch the optional ones off, and write their own
  (service mails, promotions, newsletters), with a tab per language and the mail as the reader gets it beside it;
- **one branded layout** for every mail (the app's name, colours, logo and footer), the same for the preview and the
  sent mail, table-based with inline styles so every mail client shows it;
- `send("welcome", { to, locale, name })`: renders the mail with the words the admin saved (or the starter words until
  then) and hands it to the app's own mail transport.

It started as the IGS-Pharma back-office e-mail centre, made app-neutral.

**Every installation is independent.** The templates live in the app's own database (three tables, optionally in a
schema of the app's own); nothing is shared between apps, and no service has to be up for a mail to go out. What the
apps share is the code: one package instead of a copy of the editor, renderer and rules per app.

## Installing from another repository

Until registry publication, consume the packed artifact (`pnpm build && pnpm pack` in this folder):

```jsonc
// the app's package.json
"@asafarim/email-templates": "file:../../vendor/asafarim-email-templates-0.1.0.tgz"
```

In a Next.js app add `"@asafarim/email-templates"` to `transpilePackages`.

## 1. The catalogue

```ts
// lib/emails/catalog.ts: pure data, safe to import anywhere
import { defineEmailCatalog } from "@asafarim/email-templates";

export const catalog = defineEmailCatalog({
  locales: ["en", "nl", "fr", "de"],
  fallbackLocale: "en", // a missing text comes from here; its subject and body are required
  variables: {
    link: { link: true, secret: true, description: "The confirmation link" }, // may be the button's link
    code: { display: "code", secret: true }, // on a line of its own: shown large; never in a subject
  },
  system: {
    welcome: {
      group: "account",
      name: "Welcome mail",
      when: "Once, right after someone creates an account.",
      variables: ["name"],
      tone: "success",
      texts: {
        en: { subject: "Welcome, {{name}}", heading: "Welcome aboard", body: "Hi {{name}},\n\nGood to have you." },
        nl: { subject: "Welkom, {{name}}", body: "Dag {{name}},\n\nFijn dat u er bent." },
      },
    },
    verify_email: {
      group: "account",
      name: "Confirm e-mail address",
      when: "After sign-up: the link that confirms the address (valid 24 hours).",
      variables: ["name", "link"],
      required: ["link"], // a save without it is refused
      canSwitchOff: false, // security mails always go out
      texts: {
        en: { subject: "Confirm your address", body: "Hi {{name}},", buttonText: "Confirm", buttonUrl: "{{link}}" },
      },
    },
  },
});
```

A mistake in the catalogue (an unknown variable, a missing starter body) throws at start.

## 2. Tables

```ts
// the app's migrator, before start
import { migrate } from "@asafarim/email-templates/migrations";
await migrate(pool); // or migrate(pool, { schema: "messaging" })
```

`email_tpl_templates`, `email_tpl_texts`, `email_tpl_images` and `email_tpl_migrations`. One transaction under an
advisory lock, so two migrators can't race.

## 3. The server

```ts
// lib/emails/index.ts (server only)
import { createEmailTemplates } from "@asafarim/email-templates/server";

export const emails = createEmailTemplates({
  db: pool, // a pg.Pool
  catalog,
  schema: undefined, // as given to migrate
  brand: {
    name: "ResuMatch",
    homeUrl: "https://resumatch.asafarim.com", // paths in mails resolve against it
    preferencesPath: "/account/email", // linked under promotions and newsletters
    colors: { primary: "#3b2f8f", accent: "#22c55e" },
    footer: { city: "Brussels", email: "support@example.com" },
    logo: { contentType: "image/png", base64, width: 120, height: 40 }, // sent inside the mail
    copy: { en: { visit: "Open ResuMatch" } }, // the layout's own words, optional
  },
  sender: {
    // the app's own transport; inline images are the logo (`cid:`)
    send: async (mail) => {
      await transporter.sendMail({
        from,
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        attachments: mail.inlineImages.map((i) => ({
          cid: i.cid,
          filename: i.filename,
          contentType: i.contentType,
          content: i.base64,
          encoding: "base64",
        })),
      });
    },
  },
  onAudit: (event, { tx, actor }) => writeAuditRow(tx, event, actor), // same transaction; field names only
  canArchive: async (templateId, tx) => !(await campaignStillUses(tx, templateId)), // optional
});

// where an account is created
await emails.send("welcome", { to: user.email, locale: user.locale, name: user.name });
// → { sent: false } when an admin switched it off
```

`render(key, …)` gives the mail without sending it (for a queue or a worker).

## 4. The admin screen

```ts
// app/api/admin/email-templates/[...path]/route.ts
import { createAdminHandler, routeHandlers } from "@asafarim/email-templates/handlers";

const handler = createAdminHandler(emails, {
  basePath: "/api/admin/email-templates",
  origin: "https://resumatch.asafarim.com", // writes from another origin are refused
  authorize: async (request) => {
    const user = await currentAdmin(request); // the app's own role check
    return user ? { type: "user", id: user.id } : null; // null → 403
  },
});
export const { GET, POST, PUT } = routeHandlers(handler);
```

```tsx
// app/admin/emails/page.tsx
import { EmailTemplatesAdmin } from "@asafarim/email-templates/react";
import "@asafarim/email-templates/styles.css"; // optional; every element has an `et-…` class

export default function Page() {
  return <EmailTemplatesAdmin apiBase="/api/admin/email-templates" uiLocale="en" />;
}
```

The default look reads custom properties, so an app maps it to its tokens:
`.et-root { --et-primary: var(--color-primary); --et-radius: var(--radius-lg); }`.

## The rules

- A system template keeps its key and category; nothing else becomes one. It can't be archived, and one with
  `canSwitchOff: false` can't be switched off.
- Saves are optimistic: the editor sends the `rev` it opened; an older one is refused (`stale`, 409).
- Every field is checked again on the server: lengths, links (`https://…` or a path of the app; a system mail may use
  its link values as the button link), the values a system mail can't go without (in every language as it is sent,
  its own words or the fallback's), no secret value in a subject. The catalogue's starter words meet the same rules:
  `defineEmailCatalog` throws if one would send a security mail without its code or link.
- Logos: PNG, JPEG or GIF (the bytes decide, not the file name), at most 512 KB and 16–2000 px a side; the same bytes
  uploaded twice give one image (a unique index, so also for two uploads at once); a cut-off file is refused.
- The body markup: a blank line starts a paragraph, `- ` a list, `> ` a note in the tone's colour, `**bold**`,
  `[label](https://…)` or `[label](/path)`. The blocks and the inline markup are read from the template before any value
  is put in, in one pass: a value can never make a list, a link or bold text, nor bring in another value
  (`{{code}}` in a name stays as typed); everything is escaped.
- The footer's unsubscribe link: only under promotions and newsletters, and only when `preferencesPath` is set. A path
  (`/account/email`) needs `homeUrl` too, or there is no link; a full `https://` address works on its own.

## Not covered (yet)

Campaigns, audiences and marketing consent stay in the app (IGS-Pharma keeps its own); the package gives
`needsMarketingConsent(category)` and the footer's unsubscribe link, not the sending of a campaign.

## Tests

`pnpm test`. The PostgreSQL tests run when `EMAIL_TEMPLATES_TEST_DATABASE_URL` is an admin URL: each run creates and
drops its own database.
