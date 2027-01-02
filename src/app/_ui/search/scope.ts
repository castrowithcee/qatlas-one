import { useEffect, useSyncExternalStore } from "react";
import type { FilterValue } from "../filter";
import { ARCHIVED, BELOW_PAGE, STATE } from "./address";

/** What a search can be narrowed to: everything in a place, or a page with all below it. */
export type SearchScope = {
  kind: "place" | "page";
  id: string;
  name: string;
  /** Of a place, whose content then is archived as well. */
  archived?: boolean;
};

/** The same scope as filters of the search page. */
export const scopeFilters = ({
  kind,
  id,
  archived,
}: SearchScope): FilterValue =>
  kind === "page"
    ? { [BELOW_PAGE]: [id] }
    : { ort: [id], ...(archived && { [STATE]: [ARCHIVED] }) };

/** The same scope as parameters of the API. What is in a place counts there, archived or not. */
export const scopeParams = (
  scope: SearchScope | undefined,
): Record<string, string> =>
  scope ? { [scope.kind]: scope.id } : { archived: "false" };

let opener: ((scope: SearchScope) => void) | undefined;
let early: SearchScope | undefined;

/** Opens the quick search for a scope, from wherever it is offered. */
export function askToSearch(scope: SearchScope) {
  if (opener) opener(scope);
  // A link may take a click before the effects of the frame have run.
  else early = scope;
}

export function onSearchAsked(open: (scope: SearchScope) => void) {
  opener = open;
  if (early) open(early);
  early = undefined;
  return () => void (opener = undefined);
}

let here: SearchScope | undefined;
const listeners = new Set<() => void>();
function tell(next: SearchScope | undefined) {
  here = next;
  for (const listener of listeners) listener();
}

/** Says which place is open, for the quick search that opens with its key. */
export function useTellPlace({ id, name, archived }: SearchScope) {
  useEffect(() => {
    const scope: SearchScope = { kind: "place", id, name, archived };
    tell(scope);
    return () => {
      // The next place may have told already.
      if (here === scope) tell(undefined);
    };
  }, [id, name, archived]);
}

/** The open place. */
export const useOpenPlace = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => here,
    () => undefined,
  );
