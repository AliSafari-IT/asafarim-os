"use server";
/** The public names a person chooses (learner username, author name) and their consent to each ranking. The session says who; the form never does. */
import { redirect } from "next/navigation";
import { chooseAuthorName, removeAuthorName } from "@/lib/authors";
import { getPublishedCourse } from "@/lib/courses";
import { db } from "@/lib/db";
import { gate } from "@/lib/gate";
import { learnerGate } from "@/lib/learner";
import { PERMISSIONS } from "@/lib/policy";
import { removeUsername, setAvatar, setUsername } from "@/lib/profile";
import { joinBoard, leaveBoard } from "@/lib/rankings";
import { createLimiter, type Limiter } from "@/lib/rate-limit";
import { isSlug } from "@/lib/validation";

const g = globalThis as unknown as { knowledgeUsernameLimiter?: Limiter };
/** Trying names one after another would tell which are taken: ten at once, then one every six seconds. */
const limiter = (g.knowledgeUsernameLimiter ??= createLimiter({ perMinute: 10, burst: 10 }));

const field = (f: FormData, name: string) => {
  const v = f.get(name);
  return typeof v === "string" ? v : "";
};

/** The account page, or the ranking the form was on: never an address the form makes up. */
function backTo(formData: FormData): string {
  const slug = /^\/courses\/([^/]+)\/rankings$/.exec(field(formData, "back"))?.[1];
  return slug && isSlug(slug) ? `/courses/${slug}/rankings` : "/account";
}

export async function saveUsernameAction(formData: FormData) {
  const back = backTo(formData);
  const gate = await learnerGate();
  if (!gate.ok) redirect(`${back}?error=learning_${gate.error}`);
  if (!limiter.take(gate.subject).ok) redirect(`${back}?error=username_busy`);
  const r = await setUsername(await db(), gate.subject, field(formData, "username"));
  redirect(r.ok ? `${back}?done=username_saved` : `${back}?error=${r.error}`);
}

export async function saveAvatarAction(formData: FormData) {
  const gate = await learnerGate();
  if (!gate.ok) redirect(`/account?error=learning_${gate.error}`);
  const picture = field(formData, "picture");
  const saved = await setAvatar(await db(), gate.subject, picture ? `${picture}-${field(formData, "colour")}` : null);
  redirect(saved ? "/account?done=avatar_saved#avatar" : "/account?error=avatar_invalid#avatar");
}

export async function removeUsernameAction() {
  const gate = await learnerGate();
  if (!gate.ok) redirect(`/account?error=learning_${gate.error}`);
  await removeUsername(await db(), gate.subject);
  redirect("/account?done=username_removed");
}

/** Only someone who may write: a learner has no articles to sign. */
export async function saveAuthorNameAction(formData: FormData) {
  const g = await gate(PERMISSIONS.create);
  if (!g.ok) {
    const error = { 401: "learning_unauthenticated", 403: "author_name_forbidden", 503: g.body.error }[g.status];
    redirect(`/account?error=${error}#author`);
  }
  const r = await chooseAuthorName(await db(), g.subject, field(formData, "name"));
  redirect(r.ok ? "/account?done=author_name_saved#author" : `/account?error=${r.error}#author`);
}

/** Anyone may take their own name off, also after they stopped being an author: the articles stay public. */
export async function removeAuthorNameAction() {
  const gate = await learnerGate();
  if (!gate.ok) redirect(`/account?error=learning_${gate.error}#author`);
  await removeAuthorName(await db(), gate.subject);
  redirect("/account?done=author_name_removed#author");
}

async function onBoard(formData: FormData, change: (subject: string, courseId: string) => Promise<string>) {
  const slug = field(formData, "slug");
  if (!isSlug(slug)) redirect("/courses");
  const back = `/courses/${slug}/rankings`;
  const gate = await learnerGate();
  if (!gate.ok) redirect(`${back}?error=learning_${gate.error}`);
  const course = await getPublishedCourse(await db(), slug);
  if (!course) redirect("/courses");
  redirect(`${back}?${await change(gate.subject, course.id)}`);
}

export async function joinRankingAction(formData: FormData) {
  await onBoard(formData, async (subject, courseId) => {
    const r = await joinBoard(await db(), subject, courseId);
    return r.ok ? "done=ranking_joined" : `error=ranking_${r.error}`;
  });
}

export async function leaveRankingAction(formData: FormData) {
  await onBoard(formData, async (subject, courseId) => {
    await leaveBoard(await db(), subject, courseId);
    return "done=ranking_left";
  });
}
