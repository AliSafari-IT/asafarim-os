/**
 * The OS top bar on every page: the brand, Home, Library, Courses, My learning and Search (one Menu button on a phone,
 * which lists Assessments too), the theme toggle and, for a signed-in person, the app
 * switcher and account menu. Guests get a sign-in button and nothing that needs core-api. The Studio
 * link is shown only to someone who holds knowledge.content.create (the studio re-checks it anyway).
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
import { NavMenu } from "./NavMenu";
import { SignOutIcon } from "./SignOutIcon";

export const APP_NAME = "ASafariM Knowledge";

export async function TopBar({ next = "/" }: { next?: string }) {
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
    <header className="topbar os-topbar" data-asafarim-session={subject ? "active" : undefined}>
      <div className="topbar-inner">
        <AppBrand name={APP_NAME} glyph="KN" icon={<KnowledgeMark />} />
        <nav className="tools" aria-label="Account" data-testid="who">
          <Link href="/" className="nav-link" data-testid="home-link">
            Home
          </Link>
          <Link href="/library" className="nav-link" data-testid="library-link">
            Library
          </Link>
          <Link href="/courses" className="nav-link" data-testid="courses-link">
            Courses
          </Link>
          <Link href="/learning" className="nav-link" data-testid="learning-link">
            My learning
          </Link>
          <Link href="/search" className="nav-link" data-testid="search-link">
            Search
          </Link>
          {isAuthor ? (
            <Link href="/studio" className="nav-link" data-testid="studio-link">
              Studio
            </Link>
          ) : null}
          <NavMenu
            links={[
              { href: "/", label: "Home" },
              { href: "/library", label: "Library" },
              { href: "/courses", label: "Courses" },
              { href: "/learning", label: "My learning" },
              { href: "/assessments", label: "Assessments" },
              { href: "/search", label: "Search" },
              ...(isAuthor ? [{ href: "/studio", label: "Studio" }] : []),
            ]}
          />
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
        </nav>
      </div>
    </header>
  );
}
