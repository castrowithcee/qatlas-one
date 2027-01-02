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

/** The same scope as parameters of the API. */
export const scopeParams = (
  scope: SearchScope | undefined,
): Record<string, string> =>
  scope?.kind === "page"
    ? { page: scope.id }
    : {
        archived: String(scope?.archived ?? false),
        ...(scope && { place: scope.id }),
      };

const ASKED = "qatlas-one:search";
type Asked = CustomEvent<SearchScope>;

/** Opens the quick search for a scope, from wherever it is offered. */
export const askToSearch = (scope: SearchScope) =>
  void window.dispatchEvent(new CustomEvent(ASKED, { detail: scope }));

export function onSearchAsked(open: (scope: SearchScope) => void) {
  const listener = (event: Event) => open((event as Asked).detail);
  window.addEventListener(ASKED, listener);
  return () => window.removeEventListener(ASKED, listener);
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
