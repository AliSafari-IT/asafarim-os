"use server";
/**
 * A learner's own progress: where they are, lessons marked complete, study cards and the weekly goal. Signed in is
 * enough. Each action works out who is asking from the session, never from what the browser sends, and lib/learning.ts
 * touches only that account's rows.
 */
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { isUuid } from "@/lib/content";
import { learnerGate } from "@/lib/learner";
import {
  completeLesson,
  lessonHref,
  openLesson,
  reopenLesson,
  resetCards,
  reviewCard,
  setWeeklyGoal,
} from "@/lib/learning";
import { isSlug } from "@/lib/validation";

const field = (f: FormData, name: string) => {
  const v = f.get(name);
  return typeof v === "string" ? v : "";
};

/** Called by the lesson page when it opens. False when the place wasn't saved. */
export async function openLessonAction(slug: string, lessonId: string): Promise<boolean> {
  const g = await learnerGate();
  if (!g.ok || !isSlug(String(slug)) || !isUuid(String(lessonId))) return false;
  return openLesson(await db(), g.subject, slug, lessonId);
}

/** "Mark complete and continue": on to the next lesson, or back to the course after the last one. */
export async function completeLessonAction(formData: FormData) {
  const slug = field(formData, "slug");
  const lessonId = field(formData, "lesson");
  if (!isSlug(slug) || !isUuid(lessonId)) redirect("/courses");
  const here = lessonHref(slug, lessonId);
  const g = await learnerGate();
  if (!g.ok) redirect(`${here}?error=learning_${g.error}`);
  const r = await completeLesson(await db(), g.subject, { slug, lessonId, timeZone: field(formData, "tz") });
  if (!r.ok) redirect("/courses");
  redirect(r.next ? `${lessonHref(slug, r.next.lessonId)}?done=lesson_completed` : `/courses/${slug}?done=last_lesson`);
}

export async function reopenLessonAction(formData: FormData) {
  const slug = field(formData, "slug");
  const lessonId = field(formData, "lesson");
  if (!isSlug(slug) || !isUuid(lessonId)) redirect("/courses");
  const here = lessonHref(slug, lessonId);
  const g = await learnerGate();
  if (!g.ok) redirect(`${here}?error=learning_${g.error}`);
  await reopenLesson(await db(), g.subject, slug, lessonId);
  redirect(`${here}?done=lesson_reopened`);
}

/** Called by the study deck for each card marked. False when it wasn't saved. */
export async function reviewCardAction(slug: string, cardId: string, known: boolean, tz: string): Promise<boolean> {
  const g = await learnerGate();
  if (!g.ok || !isSlug(String(slug)) || !isUuid(String(cardId))) return false;
  return reviewCard(await db(), g.subject, { slug, cardId, known: known === true, timeZone: tz });
}

export async function resetCardsAction(slug: string): Promise<boolean> {
  const g = await learnerGate();
  if (!g.ok || !isSlug(String(slug))) return false;
  await resetCards(await db(), g.subject, slug);
  return true;
}

export async function setGoalAction(formData: FormData) {
  const g = await learnerGate();
  if (!g.ok) redirect(`/learning?error=learning_${g.error}`);
  const raw = field(formData, "goal").trim();
  const ok = await setWeeklyGoal(await db(), g.subject, raw === "" || raw === "0" ? null : Number(raw));
  redirect(ok ? "/learning?done=goal_saved#goal" : "/learning?error=learning_goal#goal");
}
