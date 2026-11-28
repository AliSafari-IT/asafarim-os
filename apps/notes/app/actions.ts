"use server";

import { safeNext } from "@asafarim/app-sdk";

import { ACCESS_COOKIE_NAME } from "@asafarim/app-sdk";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { endSessionHref, signIn, signOut } from "@/lib/auth";
import { countNotes, createNote } from "@/lib/db";
import { gate } from "@/lib/gate";
import { getPlatform } from "@/lib/platform";

export async function signInAction(form?: FormData) {
  await signIn("asafarim", { redirectTo: form ? safeNext(String(form.get("next") ?? "/")) : "/" });
}

export async function signOutAction() {
  // Drop the gateway's access token with the session. A __Host- cookie is only accepted (or removed)
  // with Secure, Path=/ and no Domain, so it's set expired with exactly those attributes.
  (await cookies()).set(ACCESS_COOKIE_NAME, "", {
    maxAge: 0,
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
  });
  await signOut({ redirect: false });
  // Then out of identity too: otherwise "Sign in" goes straight back into the same account without asking.
  redirect(await endSessionHref());
}

export async function createNoteAction(formData: FormData) {
  const g = await gate("notes.write");
  if (!g.ok) {
    const q = new URLSearchParams({ error: g.body.error });
    if (g.body.permission) q.set("permission", g.body.permission);
    redirect(`/?${q}`);
  }
  const title = String(formData.get("title") ?? "").trim();
  const body = String(formData.get("body") ?? "");
  if (!title || title.length > 200 || body.length > 10_000) redirect("/?error=invalid_note");
  if ((await countNotes()) >= getPlatform().config.getInt("limits.maxNotes")) redirect("/?error=limit_reached");
  await createNote(g.subject, title, body);
  revalidatePath("/");
  redirect("/");
}
