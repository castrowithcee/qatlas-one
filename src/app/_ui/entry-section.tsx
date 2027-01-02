import type { Actor } from "@/lib/auth/actor";
import type { NamedKind } from "@/lib/links/address";
import { EntryList } from "./entry-list";
import { linkingEntries } from "./linked-data";
import { toEntryRows } from "./linking-entries";

/** What links to a task, project or page from bases. */
export async function EntrySection({
  actor,
  workspaceId,
  kind,
  id,
}: {
  actor: Actor;
  workspaceId: string;
  kind: NamedKind;
  id: string;
}) {
  const list = await linkingEntries(actor, kind, id);
  if (!list) return null;
  return (
    <EntryList
      key={id}
      workspaceId={workspaceId}
      kind={kind}
      id={id}
      first={toEntryRows(list)}
      hidden={list.hidden}
    />
  );
}
