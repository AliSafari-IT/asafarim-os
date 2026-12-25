# Changelog

## 0.1.0

First release: the IGS-Pharma back-office e-mail centre, made app-neutral.

- `defineEmailCatalog`: an app's languages, values and automatic mails with starter words.
- `validateEmailTemplate`, `resolveEmailText`, `renderEmail`: the rules and the one branded layout (colours, logo,
  footer and layout words per app).
- `migrate`: three tables in the app's own database, optionally in a schema of its own.
- `createEmailTemplates`: list, edit, archive, logos, preview, `render` and `send` by key, with audit hooks.
- `createAdminHandler`: the admin HTTP API (Fetch API), same-origin writes, the app's own authorisation.
- `EmailTemplatesAdmin`: the admin screen (list, editor with a tab per language, live preview), in English, Dutch,
  French and German.
