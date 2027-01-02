import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import { getSessionActor } from "@/lib/auth/access";
import type { Actor } from "@/lib/auth/actor";
import { requireSession } from "@/lib/auth/page";
import { pageReader } from "@/lib/auth/page-reader";
import { getProjectFields } from "@/lib/fields";
import { getProject, getProjectHead } from "@/lib/projects";

/** Shared by the layout and the page of one request, so that nothing is read twice. */
export const sessionActor = cache(async () => getSessionActor(await headers()));
export const readProject = cache(getProject);
export const readProjectHead = cache(getProjectHead);
export const readTaskFields = cache((actor: Actor, projectId: string) =>
  getProjectFields(actor, projectId, "task"),
);

/**
 * 404 without access, and when the project belongs to another workspace than the address says. What a page only reads,
 * it reads as `reader`, see pageReader.
 */
export async function requireProject(workspaceId: string, projectId: string) {
  const session = await requireSession();
  const actor = await sessionActor();
  const reader = actor && pageReader(actor);
  const project = reader && (await readProjectHead(reader, projectId));
  if (!actor || !reader || !project || project.workspaceId !== workspaceId) {
    notFound();
  }
  return { session, actor, reader, project };
}

/** The same for a page that shows more of the project than its head. */
export async function requireWholeProject(
  workspaceId: string,
  projectId: string,
) {
  const found = await requireProject(workspaceId, projectId);
  const project = await readProject(found.reader, projectId);
  if (!project) notFound();
  return { ...found, project };
}
