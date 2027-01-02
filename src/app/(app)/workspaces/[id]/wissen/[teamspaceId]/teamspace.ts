import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import { getSessionActor } from "@/lib/auth/access";
import { requireSession } from "@/lib/auth/page";
import { pageReader } from "@/lib/auth/page-reader";
import { getTeamspace } from "@/lib/teamspaces";

/** Shared by the layout and the page of one request, so that nothing is read twice. */
const sessionActor = cache(async () => getSessionActor(await headers()));
const readTeamspace = cache(getTeamspace);

/**
 * 404 without access, and when the teamspace belongs to another workspace than the address says. What a page reads, it
 * reads as `reader`, see pageReader.
 */
export async function requireTeamspace(
  workspaceId: string,
  teamspaceId: string,
) {
  const session = await requireSession();
  const actor = await sessionActor();
  const reader = actor && pageReader(actor);
  const teamspace = reader && (await readTeamspace(reader, teamspaceId));
  if (!reader || !teamspace || teamspace.workspaceId !== workspaceId)
    notFound();
  return { session, reader, teamspace };
}
