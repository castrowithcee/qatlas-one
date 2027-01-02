import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { cache } from "react";
import { getSessionActor } from "@/lib/auth/access";
import { requireSession } from "@/lib/auth/page";
import { pageReader } from "@/lib/auth/page-reader";
import { getBase, listBaseTables } from "@/lib/bases";
import { hasPlacePermission } from "@/lib/permissions";

/** Shared by the layout and the page of one request, so that nothing is read twice. */
const sessionActor = cache(async () => getSessionActor(await headers()));
const readBase = cache(getBase);

/**
 * 404 without access, and when the base belongs to another workspace than the address says. What a page reads, it reads
 * as `reader`, see pageReader.
 */
export async function requireBase(workspaceId: string, baseId: string) {
  const session = await requireSession();
  const actor = await sessionActor();
  const reader = actor && pageReader(actor);
  const [base, canManage] = reader
    ? await Promise.all([
        readBase(reader, baseId),
        hasPlacePermission("base", reader, baseId, "project.manage"),
      ])
    : [null, false];
  if (!reader || !base || base.workspaceId !== workspaceId) notFound();
  return {
    session,
    reader,
    base,
    canManage,
    /** Whether it takes changes from whoever may make them. */
    takesChanges: !base.archived && base.isOpen,
  };
}

/** The base with its tables in their order, with what a change of one is based on. */
export async function requireBaseTables(workspaceId: string, baseId: string) {
  const found = await requireBase(workspaceId, baseId);
  const page = await listBaseTables(found.reader, baseId, {
    limit: 500,
    after: null,
  });
  if (!page) notFound();
  return { ...found, tables: page.items };
}
