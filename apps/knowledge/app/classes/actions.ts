"use server";
/** A learner's own classes: ask to join with a code, leave, and choose whether to be in a class's ranking. */
import { redirect } from "next/navigation";
import { leaveClass, requestToJoin, setOnClassBoard } from "@/lib/classes";
import { isUuid } from "@/lib/content";
import { db } from "@/lib/db";
import { learnerGate } from "@/lib/learner";
import { createLimiter, type Limiter } from "@/lib/rate-limit";

const g = globalThis as unknown as { knowledgeClassLimiter?: Limiter };
/** Codes can't be guessed at this rate: ten tries at once, then one every six seconds, per account. */
const limiter = (g.knowledgeClassLimiter ??= createLimiter({ perMinute: 10, burst: 10 }));

const field = (f: FormData, name: string) => {
  const v = f.get(name);
  return typeof v === "string" ? v : "";
};

export async function joinClassAction(formData: FormData) {
  const gate = await learnerGate();
  if (!gate.ok) redirect(`/learning?error=learning_${gate.error}#classes`);
  if (!limiter.take(gate.subject).ok) redirect("/learning?error=class_busy#classes");
  const r = await requestToJoin(await db(), gate.subject, field(formData, "code").slice(0, 40));
  if (!r.ok) redirect(`/learning?error=class_${r.error}#classes`);
  redirect(`/learning?done=${r.already ? "class_already" : "class_requested"}#classes`);
}

export async function leaveClassAction(formData: FormData) {
  const gate = await learnerGate();
  if (!gate.ok) redirect(`/learning?error=learning_${gate.error}#classes`);
  const id = field(formData, "class");
  if (isUuid(id)) await leaveClass(await db(), gate.subject, id);
  redirect("/learning?done=class_left#classes");
}

export async function classBoardAction(formData: FormData) {
  const gate = await learnerGate();
  if (!gate.ok) redirect(`/learning?error=learning_${gate.error}#classes`);
  const id = field(formData, "class");
  const on = field(formData, "on") === "1";
  if (!isUuid(id) || !(await setOnClassBoard(await db(), gate.subject, id, on)))
    redirect("/learning?error=class_not_member#classes");
  redirect(`/classes/${id}?done=${on ? "ranking_joined" : "ranking_left"}`);
}
