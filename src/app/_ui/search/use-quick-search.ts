import { useEffect, useState } from "react";
import { SEARCH_PATH } from "@/lib/auth/routes";
import { onSearchAsked, type SearchScope } from "./scope";
import { useLazyComponent } from "../use-lazy-component";

const loadQuickSearch = () =>
  import("./quick-search").then((loaded) => loaded.QuickSearch);

/** Strg+K or Cmd+K, unless something else has taken it: The editor uses it for links. */
function takesKey(event: KeyboardEvent) {
  if (event.key.toLowerCase() !== "k" || !(event.ctrlKey || event.metaKey))
    return false;
  if (event.altKey || event.shiftKey || event.defaultPrevented) return false;
  event.preventDefault();
  return true;
}

// Effects run only after hydration. Until then this keeps a key pressed on the visible page.
let isAskedEarly = false;
function onEarlyKey(event: KeyboardEvent) {
  if (takesKey(event)) isAskedEarly = true;
}
if (typeof window !== "undefined") {
  window.addEventListener("keydown", onEarlyKey);
}

/** The dialog of the quick search, opened from the sidebar or with its key. Not where `isOff`. */
export function useQuickSearch(pathname: string, isOff = false) {
  const [opened, setOpened] = useState<{
    at: string;
    scope?: SearchScope;
  } | null>(null);
  // Another page, such as after going back, closes it.
  if (opened && opened.at !== pathname) setOpened(null);
  const isOpen = !isOff && opened?.at === pathname;
  const { Component, hasFailed } = useLazyComponent(isOpen, loadQuickSearch);
  useEffect(() => {
    // Without the code of the dialog the page does the same.
    if (isOpen && hasFailed) window.location.assign(SEARCH_PATH);
  }, [isOpen, hasFailed]);
  useEffect(() => {
    window.removeEventListener("keydown", onEarlyKey);
    const wasAsked = isAskedEarly;
    isAskedEarly = false;
    if (isOff) return;
    const open = (scope?: SearchScope) => setOpened({ at: pathname, scope });
    const stop = onSearchAsked(open);
    const onKey = (event: KeyboardEvent) => void (takesKey(event) && open());
    window.addEventListener("keydown", onKey);
    if (wasAsked) open();
    return () => {
      stop();
      window.removeEventListener("keydown", onKey);
    };
  }, [pathname, isOff]);
  return {
    open: () => setOpened({ at: pathname }),
    close: () => setOpened(null),
    scope: opened?.scope,
    setScope: (scope?: SearchScope) => setOpened({ at: pathname, scope }),
    Dialog: isOpen ? Component : undefined,
  };
}
