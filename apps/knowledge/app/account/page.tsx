import { Passkeys, SignOut } from "@asafarim/app-auth/react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { signInAction } from "@/app/actions";
import { removeAuthorNameAction, removeUsernameAction } from "@/app/account/profile-actions";
import { AuthorNameForm } from "@/components/AuthorNameForm";
import { SITE_BYLINE } from "@/components/ArticleByline";
import { Notices } from "@/components/Notices";
import { TopBar } from "@/components/TopBar";
import { LearnerAvatar } from "@/components/Avatar";
import { AvatarForm } from "@/components/AvatarForm";
import { UsernameForm } from "@/components/UsernameForm";
import { auth } from "@/lib/auth";
import { authMode } from "@/lib/auth-mode";
import { getAuthorName } from "@/lib/authors";
import { db } from "@/lib/db";
import { describeAccess } from "@/lib/gate";
import { one, type SearchParams } from "@/lib/params";
import { PERMISSIONS } from "@/lib/policy";
import { getProfile, joinedBoards } from "@/lib/profile";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Account", robots: { index: false, follow: false } };

/**
 * The signed-in person's Knowledge account: their public username (#519), the name on their articles if they write and, when the accounts are Knowledge's own
 * (#481, app-auth), roles, passkeys, sign out here or everywhere.
 */
export default async function AccountPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const ownAccounts = authMode() === "app-auth";
  const session = await auth();
  if (!session?.user?.id) {
    if (ownAccounts) redirect("/login?next=%2Faccount");
    return (
      <>
        <TopBar next="/account" />
        <main data-testid="account-sign-in">
          <h1>Account</h1>
          <form action={signInAction} className="card">
            <input type="hidden" name="next" value="/account" />
            <p>Sign in to see your account.</p>
            <button type="submit">Sign in</button>
          </form>
        </main>
      </>
    );
  }
  const subject = session.user.id;
  const pool = await db();
  const [access, profile, boards, author] = await Promise.all([
    describeAccess(subject),
    getProfile(pool, subject),
    joinedBoards(pool, subject),
    getAuthorName(pool, subject),
  ]);
  const mayWrite = access.permissions.includes(PERMISSIONS.create);
  const username = profile?.username ?? null;
  return (
    <>
      <TopBar next="/account" />
      <main data-testid="account">
        <h1>Account</h1>
        <Notices error={one(sp.error)} done={one(sp.done)} />
        {ownAccounts ? (
          <section className="card">
            <p>
              Signed in as <strong>{session.user.email}</strong>
            </p>
            <p className="muted" data-testid="account-roles">
              {access.roles.length ? `Roles: ${access.roles.join(", ")}` : "No author or editor role yet."}
            </p>
          </section>
        ) : null}
        {mayWrite || author ? (
          <section className="card" id="author" aria-labelledby="author-heading" data-testid="author-profile">
            <h2 id="author-heading">Author name</h2>
            <p data-testid="author-current">
              {author ? (
                <>
                  Your articles say <strong>By {author.name}</strong>.
                </>
              ) : (
                <>
                  Your articles are credited to <strong>{SITE_BYLINE}</strong>.
                </>
              )}
            </p>
            {mayWrite ? <AuthorNameForm name={author?.name ?? null} /> : null}
            {author ? (
              <form action={removeAuthorNameAction}>
                <button type="submit" className="secondary danger" data-testid="remove-author-name">
                  Remove author name
                </button>
                <p className="muted">
                  {ownAccounts
                    ? "Your articles stay public and are credited to the site."
                    : "Your articles are credited to the site until you next open the Studio, which uses your account's name."}
                </p>
              </form>
            ) : null}
          </section>
        ) : null}
        <section className="card" id="profile" aria-labelledby="profile-heading" data-testid="learning-profile">
          <h2 id="profile-heading">Public username</h2>
          <p>
            Optional. It is only shown in rankings you join yourself. Without one you are in no ranking, and nothing
            else on the site changes.
          </p>
          <UsernameForm username={username} back="/account" />
          {profile ? (
            <>
              <h3 id="avatar">Your avatar</h3>
              <p className="current-avatar">
                <LearnerAvatar {...profile} /> <strong>{profile.username}</strong>
              </p>
              <p className="muted">It is shown beside your username, in the same places and nowhere else.</p>
              <AvatarForm avatar={profile.avatar} />
              <h3>Your course rankings</h3>
              {boards.length ? (
                <ul data-testid="joined-boards">
                  {boards.map((b) => (
                    <li key={b.slug}>
                      {b.open ? <Link href={`/courses/${b.slug}/rankings`}>{b.title}</Link> : `${b.title} (closed now)`}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">You are in no course ranking. Join one from a course&apos;s Rankings tab.</p>
              )}
              <p className="muted">
                Class rankings are on each class&apos;s page, under <Link href="/learning#classes">My learning</Link>.
              </p>
              <form action={removeUsernameAction}>
                <button type="submit" className="secondary danger" data-testid="remove-username">
                  Remove username and leave every ranking
                </button>
              </form>
            </>
          ) : null}
        </section>
        {ownAccounts ? (
          <>
            <section className="card">
              <Passkeys />
            </section>
            <section className="card app-auth-signouts">
              <SignOut />
              <SignOut everywhere />
            </section>
          </>
        ) : null}
      </main>
    </>
  );
}
