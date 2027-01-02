"use client";

import Link from "next/link";
import { SEARCH_PATH } from "@/lib/auth/routes";
import { buttonClass } from "../button";
import { Icon } from "../icons";
import { searchQuery } from "./address";
import { isPlainClick } from "./plain-click";
import { askToSearch, scopeFilters, useTellPlace } from "./scope";

/** In the head of a place: the quick search for what is in it. Without script the search page does the same. */
export function SearchHere({
  place,
}: {
  place: { id: string; name: string; archived?: boolean };
}) {
  const scope = { ...place, kind: "place" as const };
  useTellPlace(scope);
  return (
    <Link
      href={
        SEARCH_PATH +
        searchQuery({
          text: "",
          tab: null,
          filters: scopeFilters(scope),
          titleOnly: false,
        })
      }
      prefetch={false}
      aria-label={`In ${place.name} suchen`}
      data-tip="Hier suchen"
      onClick={(event) => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        askToSearch(scope);
      }}
      className={buttonClass("quiet", "square")}
    >
      <Icon name="search" />
    </Link>
  );
}
