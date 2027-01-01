/**
 * The top bar on every page: the brand (home), Learn, Library, My learning and, for someone who holds
 * knowledge.content.create, the Studio (which re-checks it anyway); a search box that is a plain form; the theme toggle
 * and the account. Guests get a sign-in button and nothing that needs core-api. On a phone the places fold into one
 * Menu button and the search box takes its own line. It starts with the skip link, whose target follows the bar.
 */
import { AppBrand, AppSwitcher, UserMenu } from "@asafarim/app-sdk/react";
import { ThemeToggle } from "@asafarim/theme/react";
import Link from "next/link";
import { signInAction, signOutAction } from "@/app/actions";
import { auth } from "@/lib/auth";
import { describeAccess } from "@/lib/gate";
import { getPlatform } from "@/lib/platform";
import { authMode } from "@/lib/auth-mode";
import { publicOrigin } from "@/lib/site";
import { PERMISSIONS } from "@/lib/policy";
import { KnowledgeMark } from "./KnowledgeMark";
import { MainNav } from "./MainNav";
import { SearchForm } from "./SearchForm";
import { SignOutIcon } from "./SignOutIcon";

export const APP_NAME = "ASafariM Knowledge";

export async function TopBar({
  next = "/",
  skipTo,
  search = true,
}: {
  next?: string;
  /**
   * The id the skip link jumps to, when the page's content doesn't start right after the bar. It starts with an
   * underscore, which a heading's anchor never has (lib/doc.ts), so an article's own section can't share it.
   */
  skipTo?: string;
  /** The search page has its own box. */
  search?: boolean;
}) {
  const session = await auth();
  const subject = session?.user?.id;
  // The platform launcher (other ASafariM apps) only with identity sign-in; app-auth (#481) accounts are Knowledge's own.
  const ownAccounts = authMode() === "app-auth";
  const [apps, access] = subject
    ? await Promise.all([
        ownAccounts
          ? Promise.resolve([])
          : getPlatform()
              .access.launcher(subject)
              .catch(() => []),
        describeAccess(subject),
      ])
    : [[], null];
  const isAuthor = access?.state === "active" && access.permissions.includes(PERMISSIONS.create);

  return (
    <>
      <a className="skip-link" href={`#${skipTo ?? "_content"}`}>
        Skip to content
      </a>
      <header className="topbar os-topbar" data-asafarim-session={subject ? "active" : undefined}>
        <div className="topbar-inner">
          <AppBrand name={APP_NAME} glyph="KN" icon={<KnowledgeMark />} />
          <MainNav studio={isAuthor} />
          {search ? <SearchForm label="Search articles and lessons" /> : null}
          <div className="tools" data-testid="who">
            <ThemeToggle />
            {subject ? (
              <>
                {ownAccounts ? (
                  <Link href="/account" className="nav-link" data-testid="account-link">
                    Account
                  </Link>
                ) : (
                  <AppSwitcher
                    apps={apps}
                    current="knowledge"
                    fallback={{ name: APP_NAME, glyph: "KN" }}
                    variant="icon"
                  />
                )}
                <UserMenu
                  name={session?.user?.name}
                  email={session?.user?.email}
                  // app-auth (#483): the account is Knowledge's own, on this origin; no link to identity or the OS home.
                  {...(ownAccounts ? { accountHref: `${publicOrigin()}/account`, home: null } : {})}
                  signOut={
                    <form action={signOutAction}>
                      <button type="submit" data-testid="sign-out">
                        <SignOutIcon />
                        Sign out
                      </button>
                    </form>
                  }
                />
              </>
            ) : (
              <form action={signInAction}>
                <input type="hidden" name="next" value={next} />
                <button type="submit" className="secondary" data-testid="sign-in">
                  Sign in
                </button>
              </form>
            )}
          </div>
        </div>
      </header>
      {skipTo ? null : <div id="_content" tabIndex={-1} />}
    </>
  );
}
