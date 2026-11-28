# @asafarim/notify

The ASafariM OS notification centre: toast pop-ups any app can raise. The layout follows
[@asafarim/toast](https://www.npmjs.com/package/@asafarim/toast): a card with a coloured edge and a soft tint, an icon,
a bold message and an optional description, and a close button. It uses the OS theme tokens (`@asafarim/theme`), so it
follows light and dark like every other page.

## Use it in a Next.js app

```tsx
// app/layout.tsx
import { Toaster } from "@asafarim/notify/react";
import "@asafarim/notify/notify.css";

<body>
  {children}
  <Toaster />
</body>;
```

Add `"@asafarim/notify"` to `transpilePackages` in `next.config.ts`.

From client code:

```ts
import { notify } from "@asafarim/notify/react";

notify.success("Saved.", { description: "Learners see it now." });
notify.error("Couldn't save."); // errors and warnings stay until closed
```

From a server action, redirect with `?done=<code>` or `?error=<code>`, and on the page, render the app's own message for
that code (never the raw query text):

```tsx
<FlashToast variant="success" message={MESSAGES[done]} />
```

It shows once and removes `done` and `error` from the address bar, keeping the `#hash`.

## Behaviour

- Success and info close after 5 seconds. A thin bar shows the time left, and hovering or focusing the toast pauses it.
  Warnings and errors stay until closed.
- At most 4 show at once; the rest wait in a queue. A `dedupeKey` replaces a toast instead of stacking another.
- On wide screens toasts appear top right, under the top bar. On a phone they appear full width at the bottom.
- Screen readers hear success and info through a polite live region, and errors through an assertive one.
- Escape closes the newest toast while focus is in the stack.
- Reduced motion turns off the animations. Forced colours get a plain border.
