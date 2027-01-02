"use client";

import { useTranslations } from "next-intl";
import { usePathname } from "next/navigation";
import { use, useEffect } from "react";
import { createPortal } from "react-dom";
import { PHONE } from "../touch";
import { offerUndo } from "../undo";
import { useLazyComponent } from "../use-lazy-component";
import { useMedia } from "../use-media";
import type { ChatAccount } from "./conversation-view";
import { ChatWindowPlace, isChatPage, useChatWindow } from "./window-state";

const load = () => import("./chat-window").then((module) => module.ChatWindow);

/** Where the small chat window appears. Its code is loaded once it is open. */
export function ChatWindowSlot({
  account,
  maxFileBytes,
}: {
  account: ChatAccount;
  maxFileBytes: number;
}) {
  const t = useTranslations("frame.chatWindow");
  const workspaceId = use(ChatWindowPlace);
  const pathname = usePathname();
  // Without a sidebar there is no way to open it.
  const isPhone = useMedia(PHONE);
  const { isOpen } = useChatWindow(account.id, workspaceId);
  const isShown =
    workspaceId !== null && isOpen && !isPhone && !isChatPage(pathname);
  const { Component, hasFailed } = useLazyComponent(isShown, load);
  const failed = t("failed");
  useEffect(() => {
    if (isShown && hasFailed) offerUndo({ text: failed, failed: true });
  }, [isShown, hasFailed, failed]);
  if (!isShown || !Component) return null;
  // Beside the page: what stands there is hidden while the next page loads.
  return createPortal(
    <Component
      key={workspaceId}
      workspaceId={workspaceId}
      account={account}
      maxFileBytes={maxFileBytes}
    />,
    document.body,
  );
}
