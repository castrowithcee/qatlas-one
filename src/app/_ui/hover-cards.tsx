"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { parseInstanceAddress } from "@/lib/links/address";
import type { PersonCard, TaskCard } from "@/lib/hover-cards/rules";
import { claimHover } from "./hover-claim";
import { useLazyComponent } from "./use-lazy-component";

/** How long a mouse rests before something is loaded. */
const DELAY = 400;
/** So long the mouse has to get from what it points at into the card. */
const LEAVE = 250;

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Where the address of a task is enough to get a card; elsewhere it takes `data-hover`. */
const REFERENCES =
  "[data-markdown], .page-content, .ProseMirror, [data-links], [data-hover-links]";
/** Lists of tasks, what opens a menu or stands in one, and the card itself. */
const OFF =
  "[data-task-row], [data-no-hover], [role=menu], [role=listbox], [aria-haspopup], [popovertarget], [data-hover-card]";

export type CardData =
  PersonCard | TaskCard | { kind: "agent"; name: string; owner: string | null };
export type Shown = { anchor: Element; data: CardData; byFocus: boolean };

type Target =
  | { kind: "person" | "task"; id: string }
  | Extract<CardData, { kind: "agent" }>;

/** What has a card at or around the element. */
export function findHoverTarget(
  from: EventTarget | null,
): { anchor: Element; target: Target } | null {
  if (!(from instanceof Element) || from.closest(OFF)) return null;
  let anchor = from.closest("[data-hover]");
  if (anchor) {
    const value = anchor.getAttribute("data-hover")!;
    // The outermost one of the same, so that moving within it changes nothing.
    for (let above = anchor.parentElement; above; above = above.parentElement) {
      if (above.getAttribute("data-hover") === value) anchor = above;
    }
    if (value === "agent") {
      const name = anchor.getAttribute("data-hover-name") ?? "";
      const owner = anchor.getAttribute("data-hover-owner");
      return { anchor, target: { kind: "agent", name, owner } };
    }
    const [kind, id = ""] = value.split(":");
    return (kind === "person" || kind === "task") && ID.test(id)
      ? { anchor, target: { kind, id } }
      : null;
  }
  const link = from.closest("a[href]");
  if (!link?.closest(REFERENCES)) return null;
  const named = parseInstanceAddress(
    link.getAttribute("href")!,
    new URL(window.location.origin),
  );
  return named?.kind === "task"
    ? { anchor: link, target: { kind: "task", id: named.id } }
    : null;
}

/** The address that tells of the target, null where nothing can: a person outside of any workspace. */
function addressOf({ kind, id }: Extract<Target, { id: string }>) {
  const query = new URLSearchParams({ id });
  if (kind === "person") {
    const workspace = /^\/workspaces\/([^/]+)/.exec(window.location.pathname);
    if (!workspace) return null;
    query.set("workspace", workspace[1]!);
  }
  return `/hover-card?${query}`;
}

/** Whether a menu or a list is open that the element is not part of. */
function isCovered(anchor: Element) {
  return [...document.querySelectorAll("[popover=auto], [popover='']")].some(
    (popover) => {
      try {
        return popover.matches(":popover-open") && !popover.contains(anchor);
      } catch {
        return false;
      }
    },
  );
}

const inCard = (node: EventTarget | null) =>
  node instanceof Element && node.closest("[data-hover-card]") !== null;

const focusable = () => [
  ...document.querySelectorAll<HTMLElement>(
    "[data-hover-card] a[href], [data-hover-card] button",
  ),
];

/**
 * Tells `show` which card stands where, null for none. Everything is delegated from the window, and nothing is loaded
 * until a mouse rests or the keyboard focuses. What was loaded is kept until this is taken down.
 */
export function watchHoverCards(
  show: (shown: Shown | null) => void,
): () => void {
  const cache = new Map<string, CardData | null>();
  let shown: Shown | null = null;
  let pending: {
    anchor: Element;
    target: Target;
    byFocus: boolean;
    timer?: ReturnType<typeof setTimeout>;
    request: AbortController;
  } | null = null;
  /** Closed by a press or Escape: it stays closed while the mouse is on it. */
  let dismissed: Element | null = null;
  let isTouch = false;
  let leaving: ReturnType<typeof setTimeout> | undefined;
  const observer = new MutationObserver(() => {
    if (!shown || shown.anchor.isConnected) return;
    // A page that is read again replaces its links below a card that is in use.
    if (!document.querySelector("[data-hover-card]:hover")) close();
  });

  function stay() {
    clearTimeout(leaving);
    leaving = undefined;
  }
  function cancel() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.request.abort();
    pending = null;
  }
  function hide() {
    stay();
    observer.disconnect();
    if (!shown) return;
    shown = null;
    show(null);
  }
  function close() {
    cancel();
    hide();
  }
  function dismiss() {
    dismissed = shown?.anchor ?? pending?.anchor ?? dismissed;
    close();
  }

  function open(anchor: Element, data: CardData, byFocus: boolean) {
    hide();
    if (!anchor.isConnected || isCovered(anchor)) return;
    shown = { anchor, data, byFocus };
    show(shown);
    observer.observe(document.body, { subtree: true, childList: true });
  }

  async function load(target: Target, mine: NonNullable<typeof pending>) {
    if (target.kind === "agent") return target;
    const address = addressOf(target);
    if (!address) return null;
    const kept = cache.get(address);
    if (kept !== undefined) return kept;
    try {
      const response = await fetch(address, { signal: mine.request.signal });
      if (!response.ok && response.status !== 404) return null;
      const data = response.ok ? ((await response.json()) as CardData) : null;
      cache.set(address, data);
      return data;
    } catch {
      return null;
    }
  }

  function wait(anchor: Element, target: Target, byFocus: boolean) {
    cancel();
    const mine = (pending = {
      anchor,
      target,
      byFocus,
      request: new AbortController(),
    });
    pending.timer = setTimeout(async () => {
      if (isCovered(anchor)) return cancel();
      const data = await load(target, mine);
      if (pending !== mine) return;
      pending = null;
      if (data) open(anchor, data, byFocus);
    }, DELAY);
  }

  /** The mouse is on nothing that has a card. */
  function leave() {
    if (pending) cancel();
    // What the keyboard opened stays.
    if (shown && !shown.byFocus && leaving === undefined) {
      leaving = setTimeout(hide, LEAVE);
    }
  }

  const listeners = {
    pointerover(event: PointerEvent) {
      isTouch = event.pointerType === "touch";
      // A held button drags or selects.
      if (event.pointerType !== "mouse" || event.buttons) return;
      if (inCard(event.target)) {
        cancel();
        return stay();
      }
      const found = findHoverTarget(event.target);
      if (found?.anchor !== dismissed) dismissed = null;
      if (!found || found.anchor === dismissed) return leave();
      if (found.anchor === shown?.anchor) {
        cancel();
        return stay();
      }
      if (found.anchor === pending?.anchor) return;
      leave();
      wait(found.anchor, found.target, false);
    },
    pointerout(event: PointerEvent) {
      // The mouse left the window.
      if (!event.relatedTarget) leave();
    },
    pointerdown(event: PointerEvent) {
      isTouch = event.pointerType === "touch";
      if (!inCard(event.target)) dismiss();
    },
    click({ target }: Event) {
      // What leads on from the card takes it away, once the link has had its click.
      if (inCard(target) && (target as Element).closest("a")) {
        setTimeout(dismiss);
      }
    },
    dragstart: close,
    focusin({ target }: FocusEvent) {
      if (inCard(target)) return;
      const found = findHoverTarget(target);
      if (
        found &&
        !isTouch &&
        found.anchor !== dismissed &&
        (target as Element).matches(":focus-visible")
      ) {
        if (found.anchor !== shown?.anchor) {
          hide();
          wait(found.anchor, found.target, true);
        }
      } else if (shown?.byFocus) close();
    },
    focusout({ target, relatedTarget }: FocusEvent) {
      if (dismissed?.contains(target as Node)) dismissed = null;
      // Into the card and back again.
      if (
        inCard(relatedTarget) ||
        shown?.anchor.contains(relatedTarget as Node | null)
      ) {
        return;
      }
      if (shown?.byFocus || pending?.byFocus) close();
    },
    keydown(event: KeyboardEvent) {
      isTouch = false;
      if (event.isComposing) return;
      const anchor = shown?.anchor as HTMLElement | undefined;
      const isInside = inCard(event.target);
      if (event.key === "Escape") {
        if (!shown) return cancel();
        // Only the card closes, not what is below it.
        event.preventDefault();
        event.stopImmediatePropagation();
        dismiss();
        if (isInside) anchor!.focus();
      } else if (event.key === "Tab") {
        const inside = focusable();
        const at = inside.indexOf(event.target as HTMLElement);
        if (isInside) {
          if (event.shiftKey ? at > 0 : at < inside.length - 1) return;
          event.preventDefault();
          anchor?.focus();
          if (!event.shiftKey) dismiss();
        } else if (
          shown?.byFocus &&
          !event.shiftKey &&
          inside.length > 0 &&
          anchor!.contains(event.target as Node)
        ) {
          event.preventDefault();
          inside[0]!.focus();
        }
      } else if (
        !isInside &&
        !event.ctrlKey &&
        !event.metaKey &&
        !["Shift", "Control", "Meta", "Alt"].includes(event.key)
      ) {
        close();
      }
    },
    toggle(event: Event) {
      const popover = event.target as HTMLElement;
      if (
        (event as ToggleEvent).newState === "open" &&
        popover.getAttribute("popover") !== "manual" &&
        !inCard(popover)
      ) {
        close();
      }
    },
    scroll({ target }: Event) {
      if (inCard(target)) return;
      if (shown?.byFocus) return;
      const waiting = pending;
      close();
      // The mouse still rests there, and nothing tells of it again.
      if (waiting) wait(waiting.anchor, waiting.target, waiting.byFocus);
    },
    resize: close,
  };

  const unclaim = claimHover((element) => {
    const target = findHoverTarget(element)?.target;
    return target?.kind === "agent" || (!!target && addressOf(target) !== null);
  });
  const entries = Object.entries(listeners) as [string, EventListener][];
  // On the window and capturing: nothing below can keep an event from here.
  for (const [type, listener] of entries) {
    window.addEventListener(type, listener, true);
  }
  // A mouse that came to rest before this listened.
  if (window.matchMedia("(hover: hover)").matches) {
    const found = findHoverTarget(
      [...document.querySelectorAll(":hover")].at(-1) ?? null,
    );
    if (found) wait(found.anchor, found.target, false);
  }
  return () => {
    close();
    unclaim();
    for (const [type, listener] of entries) {
      window.removeEventListener(type, listener, true);
    }
  };
}

const loadCard = () =>
  import("./hover-card").then((module) => module.HoverCard);

/** The cards for people and tasks that are pointed at. Once around the signed-in app. */
export function HoverCards() {
  const pathname = usePathname();
  const [shown, setShown] = useState<Shown | null>(null);
  const { Component } = useLazyComponent(shown !== null, loadCard);
  // With another page everything is read again.
  useEffect(() => watchHoverCards(setShown), [pathname]);
  return shown && Component && <Component {...shown} />;
}
