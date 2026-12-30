"use server";
/** Learning paths in the Studio. The studio gate first; lib/paths.ts then asks for the manage-every-course permission. */
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { deletePath, savePath } from "@/lib/paths";
import { studioGate } from "@/lib/studio";
import { parseSlug } from "@/lib/validation";

const field = (f: FormData, name: string) => {
  const v = f.get(name);
  return typeof v === "string" ? v.trim() : "";
};

export async function savePathAction(formData: FormData) {
  const g = await studioGate();
  if (!g.ok) redirect(g.status === 401 ? "/studio" : `/studio/paths?error=${g.error}`);
  const title = field(formData, "title");
  const slug = parseSlug(field(formData, "slug"), title);
  if (!slug.ok) redirect("/studio/paths?error=path_invalid");
  const r = await savePath(await db(), g.actor, {
    id: field(formData, "id") || null,
    slug: slug.value,
    title,
    outcome: field(formData, "outcome"),
    prerequisites: field(formData, "prerequisites"),
    level: field(formData, "level"),
    kind: field(formData, "kind"),
    position: Number(field(formData, "position") || 0),
    published: formData.get("published") === "on",
    courseIds: formData.getAll("course").filter((v): v is string => typeof v === "string" && v !== ""),
  });
  redirect(r.ok ? "/studio/paths?done=path_saved" : `/studio/paths?error=path_${r.error}`);
}

export async function deletePathAction(formData: FormData) {
  const g = await studioGate();
  if (!g.ok) redirect(g.status === 401 ? "/studio" : `/studio/paths?error=${g.error}`);
  const ok = await deletePath(await db(), g.actor, field(formData, "id"));
  redirect(ok ? "/studio/paths?done=path_deleted" : "/studio/paths?error=path_not_found");
}
