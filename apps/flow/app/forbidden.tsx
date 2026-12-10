import { getLocale } from "@asafarim/locale/next";
import { LocaleSelector } from "@asafarim/locale/react";
import { ThemeToggle } from "@asafarim/theme/react";
import { auth } from "@/lib/auth";
import { describeAccess } from "@/lib/gate";
import { messagesFor } from "@/lib/i18n";
import { accountHref, askForAccessHref } from "@/lib/identity-links";
import { getPlatform } from "@/lib/platform";
import { signOutAction } from "./actions";

/**
 * 403: signed in, but without the permission a page or action asks for. Never a dead end: ask for access (Identity's
 * request form, Flow ticked), go back to Flow or to another app this person can open, or sign out. Shows no
 * workflows, runs or counts.
 */
export default async function Forbidden() {
  const locale = await getLocale();
  const m = messagesFor(locale);
  const session = await auth();
  const subject = session?.user?.id;
  // Someone who can read Flow was refused one part of it; anyone else has no Flow role at all.
  const canRead = subject ? (await describeAccess(subject)).permissions.includes("flow.read") : false;
  // The other apps this person can open (the app switcher's list). One that can't be loaded is left out.
  const tiles = subject
    ? await getPlatform()
        .access.launcher(subject)
        .catch(() => null)
    : null;
  const apps = (tiles ?? []).filter((a) => a.key !== "flow");
  const who = session?.user?.name ?? session?.user?.email;
  const copy = canRead ? m.noPart : m.noRole;
  return (
    <main className="signin" data-testid="forbidden">
      <span className="corner-toggle">
        <LocaleSelector locale={locale} />
        <ThemeToggle locale={locale} />
      </span>
      <div className="card signin-card no-access">
        <h1>{copy.title}</h1>
        {who ? (
          <p className="muted">
            {m.signedInAs} <strong>{who}</strong>
          </p>
        ) : null}
        <p>{copy.text}</p>
        <div className="no-access-actions">
          {canRead ? (
            <a className="button" href="/" data-testid="back-to-flow">
              {m.backToFlow}
            </a>
          ) : null}
          <a className={canRead ? "button secondary" : "button"} href={askForAccessHref()} data-testid="ask-access">
            {m.askAccess}
          </a>
        </div>
        <p className="muted">{m.askHint}</p>
        {apps.length ? (
          <nav aria-label={m.otherApps} className="no-access-apps">
            <h2>{m.otherApps}</h2>
            <ul>
              {apps.map((a) => (
                <li key={a.key}>
                  <a href={a.href}>
                    <span className="glyph" aria-hidden="true">
                      {a.glyph}
                    </span>
                    {a.name}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
        <div className="no-access-foot">
          <a href={accountHref()}>{m.yourAccount}</a>
          <form action={signOutAction}>
            <button type="submit" className="secondary">
              {m.signOut}
            </button>
          </form>
        </div>
        {canRead ? null : (
          <details className="no-access-details">
            <summary>{m.details}</summary>
            <p className="muted">
              {m.needsBefore} <span className="perm">flow.read</span>. {m.askAdminFor}{" "}
              <span className="perm">flow.viewer</span>.
            </p>
          </details>
        )}
      </div>
    </main>
  );
}
