import { createContext, useSyncExternalStore } from "react";

/**
 * Whether the small chat window is open and on which conversation, per account and workspace. Every tab keeps its
 * own in sessionStorage; localStorage only tells a new tab how the device was left. Loaded with every page, so keep
 * it free of the chat itself.
 */
export type ChatWindowState = {
  isOpen: boolean;
  /** Missing before one was ever chosen, null once the chosen one was lost. */
  channelId?: string | null;
};

/** The workspace whose chat the window may show on this page, null where there is none. */
export const ChatWindowPlace = createContext<string | null>(null);

/** Pages that are the chat, at the top or in a project or teamspace. */
const CHAT_PAGE = /^\/workspaces\/[^/]+\/(?:[^/]+\/[^/]+\/)?chat(?:\/|$)/;
export const isChatPage = (pathname: string) => CHAT_PAGE.test(pathname);

const CLOSED: ChatWindowState = { isOpen: false };
const states = new Map<string, ChatWindowState>();
const listeners = new Set<() => void>();
let isFocusWanted = false;

const keyOf = (accountId: string, workspaceId: string) =>
  `chat-window:${accountId}:${workspaceId}`;

function read(key: string): ChatWindowState {
  let state = states.get(key);
  if (state) return state;
  try {
    const kept = sessionStorage.getItem(key) ?? localStorage.getItem(key);
    state = kept ? (JSON.parse(kept) as ChatWindowState) : CLOSED;
    // From now on the tab has its own, whatever another one does.
    sessionStorage.setItem(key, JSON.stringify(state));
  } catch {
    state = CLOSED;
  }
  states.set(key, state);
  return state;
}

export function setChatWindow(
  accountId: string,
  workspaceId: string,
  change: Partial<ChatWindowState>,
) {
  const key = keyOf(accountId, workspaceId);
  const state = { ...read(key), ...change };
  states.set(key, state);
  try {
    sessionStorage.setItem(key, JSON.stringify(state));
    localStorage.setItem(key, JSON.stringify(state));
  } catch {
    // Then it lasts as long as the page.
  }
  for (const listener of listeners) listener();
}

/** Opens it for somebody who is about to write. */
export function openChatWindow(accountId: string, workspaceId: string) {
  isFocusWanted = true;
  setChatWindow(accountId, workspaceId, { isOpen: true });
  const shown = document.querySelector<HTMLElement>("[data-chat-window]");
  if (!shown) return;
  isFocusWanted = false;
  (shown.querySelector("textarea") ?? shown).focus({ preventScroll: true });
}

/** Whether a dialog makes the small window unreachable, which then counts as out of sight. */
export const isUnderDialog = (element: Element) =>
  element.closest("[data-chat-window]") !== null &&
  [...document.querySelectorAll("dialog:modal")].some(
    (dialog) => !dialog.contains(element),
  );

/** Whether the conversation that appears next was asked for, and not brought back by a reload. */
export const wantsFocus = () => isFocusWanted;
export const wantFocus = (isWanted: boolean) => void (isFocusWanted = isWanted);

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useChatWindow(accountId: string, workspaceId: string | null) {
  return useSyncExternalStore(
    subscribe,
    () => (workspaceId ? read(keyOf(accountId, workspaceId)) : CLOSED),
    () => CLOSED,
  );
}

/** As after a reload, for tests. */
export function forgetChatWindows() {
  states.clear();
  isFocusWanted = false;
}
