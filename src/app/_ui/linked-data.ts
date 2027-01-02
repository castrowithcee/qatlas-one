import { cache } from "react";
import type { Actor } from "@/lib/auth/actor";
import { listLinkingEntries } from "@/lib/bases";
import { listChatBacklinks } from "@/lib/chat";
import { getLinkOverview } from "@/lib/links";
import type { LinkKind, NamedKind } from "@/lib/links/address";
import { CHAT_BACKLINKS_PER_PAGE } from "./chat/backlink-rows";
import { ENTRIES_PER_PAGE } from "./linking-entries";

// What the sections below a page or task read, each once for a page that is rendered.

export const linkOverview = cache(getLinkOverview);

/** What the links of a task lead to. Its other tasks have sections of their own. */
export const LINKED_TO_TASK: readonly LinkKind[] = ["page", "board"];

export const linkingEntries = cache(
  (actor: Actor, kind: NamedKind, id: string) =>
    listLinkingEntries(actor, kind, id, {
      limit: ENTRIES_PER_PAGE,
      after: null,
    }),
);

export const chatBacklinks = cache(
  (actor: Actor, kind: "task" | "page", id: string) =>
    listChatBacklinks(actor, kind, id, {
      limit: CHAT_BACKLINKS_PER_PAGE,
      after: null,
    }),
);

/**
 * Begins to read all of it. The sections themselves are only reached once everything above them is there. What fails
 * here fails in the section.
 */
export function preloadLinked(
  actor: Actor,
  kind: "task" | "page",
  id: string,
): void {
  for (const reading of [
    linkOverview(actor, kind, id, kind === "task" ? LINKED_TO_TASK : undefined),
    linkingEntries(actor, kind, id),
    chatBacklinks(actor, kind, id),
  ]) {
    reading.catch(() => {});
  }
}
