import { Passkeys, SignOut } from "@asafarim/app-auth/react";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { auth } from "@/lib/auth";
import { authMode } from "@/lib/auth-mode";
import { describeAccess } from "@/lib/gate";

export const metadata: Metadata = { title: "Account", robots: { index: false, follow: false } };

/** The signed-in person's Knowledge account (#481, app-auth only): roles, passkeys, sign out here or everywhere. */
export default async function AccountPage() {
  if (authMode() !== "app-auth") notFound();
  const session = await auth();
  if (!session) redirect("/login?next=%2Faccount");
  const access = await describeAccess(session.user.id);
  return (
    <>
      <TopBar next="/account" />
      <main data-testid="account">
        <h1>Account</h1>
        <section className="card">
          <p>
            Signed in as <strong>{session.user.email}</strong>
          </p>
          <p className="muted" data-testid="account-roles">
            {access.roles.length ? `Roles: ${access.roles.join(", ")}` : "No author or editor role yet."}
          </p>
        </section>
        <section className="card">
          <Passkeys />
        </section>
        <section className="card app-auth-signouts">
          <SignOut />
          <SignOut everywhere />
        </section>
      </main>
    </>
  );
}
