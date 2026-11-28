import { Homepage } from "@/components/Homepage";
import { getLocale } from "@asafarim/locale/next";
import { LocaleSelector } from "@asafarim/locale/react";
import { ThemeToggle } from "@asafarim/theme/react";
import { messagesFor } from "@/lib/i18n";
import { signInAction } from "./actions";

/** 401: what anyone not signed in sees, on every page. Public product introduction only; no private workflow or run data. */
export default async function Unauthorized() {
  const locale = await getLocale();
  const m = messagesFor(locale);
  return (
    <Homepage
      tools={
        <span lang={locale} className="flow-tools">
          <LocaleSelector locale={locale} />
          <ThemeToggle locale={locale} />
        </span>
      }
      signIn={
        <form action={signInAction} lang={locale}>
          <button type="submit">{m.signIn}</button>
        </form>
      }
    />
  );
}
