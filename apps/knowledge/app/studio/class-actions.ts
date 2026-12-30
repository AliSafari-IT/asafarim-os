"use server";
/** An instructor's classes. The studio gate first; lib/classes.ts then checks that they manage the class's course. */
import { redirect } from "next/navigation";
import { changeClass, createClass, decideMember } from "@/lib/classes";
import { isUuid } from "@/lib/content";
import { db } from "@/lib/db";
import { studioGate } from "@/lib/studio";

const field = (f: FormData, name: string) => {
  const v = f.get(name);
  return typeof v === "string" ? v : "";
};
const back = (courseId: string | null, query: string): never =>
  redirect(courseId ? `/studio/courses/${courseId}/classes?${query}` : "/studio/courses?error=class_not_found");

export async function createClassAction(formData: FormData) {
  const g = await studioGate();
  if (!g.ok) redirect(g.status === 401 ? "/studio" : `/studio/courses?error=${g.error}`);
  const courseId = field(formData, "course");
  if (!isUuid(courseId)) back(null, "");
  const r = await createClass(await db(), g.actor, courseId, field(formData, "name"));
  if (!r.ok && r.error === "not_found") back(null, "");
  back(courseId, r.ok ? "done=class_created" : `error=class_${r.error}`);
}

export async function changeClassAction(formData: FormData) {
  const g = await studioGate();
  if (!g.ok) redirect(g.status === 401 ? "/studio" : `/studio/courses?error=${g.error}`);
  const change = field(formData, "change") === "archive" ? "archive" : "new_code";
  const courseId = await changeClass(await db(), g.actor, field(formData, "class"), change);
  back(courseId, `done=${change === "archive" ? "class_archived" : "class_code_changed"}`);
}

export async function decideMemberAction(formData: FormData) {
  const g = await studioGate();
  if (!g.ok) redirect(g.status === 401 ? "/studio" : `/studio/courses?error=${g.error}`);
  const status = field(formData, "status") === "active" ? "active" : "removed";
  const courseId = await decideMember(await db(), g.actor, field(formData, "member"), status);
  back(courseId, `done=${status === "active" ? "class_member_approved" : "class_member_removed"}`);
}
