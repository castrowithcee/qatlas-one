"use client";

import { useTranslations } from "next-intl";
import Link from "next/link";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import { chatChannelPath, chatThreadPath } from "@/lib/auth/routes";
import { Avatar } from "../actor";
import { Button, buttonClass } from "../button";
import { CONTENT_ID } from "../content-id";
import { Icon } from "../icons";
import { isPlainClick } from "../item-view";
import { Menu, MenuItems, onMenuKey, type MenuItem } from "../menu";
import { isStatus, type ChatChannel } from "./api";
import { NO_CHANNELS } from "./channel-list";
import { useFocusBack } from "./channel-view";
import { MaxFileBytes } from "./chat-frame";
import {
  ConversationView,
  useConversation,
  type ChatAccount,
} from "./conversation-view";
import { ThreadView } from "./thread-view";
import {
  setChatWindow,
  useChatWindow,
  wantFocus,
  wantsFocus,
} from "./window-state";
import { chatOf, type WorkspaceChat } from "./workspace-chat";

/** The chat of the workspace in a small window beside the page, on one conversation at a time. */
export function ChatWindow({
  workspaceId,
  account,
  maxFileBytes,
}: {
  workspaceId: string;
  account: ChatAccount;
  maxFileBytes: number;
}) {
  const t = useTranslations("frame.chatWindow");
  const chat = chatOf(workspaceId, account.id);
  const list = useSyncExternalStore(
    chat.channels.subscribe,
    chat.channels.snapshot,
    () => NO_CHANNELS,
  );
  const { status, connection, byId } = list;
  const { channelId } = useChatWindow(account.id, workspaceId);
  /** The open thread, with the conversation it belongs to. */
  const [thread, setThread] = useState<{ of: string; id: string } | null>(null);
  const listed = channelId ? byId.get(channelId) : undefined;
  const channels = list.channels.filter(({ archived }) => !archived);
  const first =
    channelId === undefined && status === "ready"
      ? (channels.find(({ general }) => general) ??
        channels[0] ??
        list.conversations[0])
      : undefined;
  const channel = connection !== "lost" && listed?.joined ? listed : null;

  const threadId = channel && thread?.of === channel.id ? thread.id : null;

  /** Could not be asked for. */
  const [unknown, setUnknown] = useState<string | null>(null);
  const hasFailed =
    connection === "lost" ||
    status === "failed" ||
    (!!channelId && unknown === channelId);

  const choose = (id: string | null) =>
    setChatWindow(account.id, workspaceId, { channelId: id });
  useEffect(() => {
    if (first) choose(first.id);
  });
  // Left, here or elsewhere.
  const isLeft = listed?.joined === false;
  useEffect(() => {
    if (isLeft) choose(null);
  });
  // Not among those that are listed, or gone.
  const isUnlisted = !!channelId && !listed && status === "ready";
  useEffect(() => {
    if (!isUnlisted) return;
    let isGone = false;
    const lost = () =>
      setChatWindow(account.id, workspaceId, { channelId: null });
    chat.api.channel(channelId).then(
      (found) => {
        if (isGone) return;
        if (found.joined) chat.show(found);
        else lost();
      },
      (error: unknown) => {
        if (isGone) return;
        if (isStatus(error, 404)) lost();
        else setUnknown(channelId);
      },
    );
    return () => void (isGone = true);
  }, [chat, channelId, isUnlisted, account.id, workspaceId]);

  const area = useRef<HTMLElement>(null);
  const isChoosing = channelId === null;
  useEffect(() => {
    if (!isChoosing || !wantsFocus()) return;
    wantFocus(false);
    area.current!.focus({ preventScroll: true });
  }, [isChoosing]);

  const close = () => {
    setChatWindow(account.id, workspaceId, { isOpen: false });
    document
      .querySelector<HTMLElement>("[data-chat-window-button]")
      ?.focus({ preventScroll: true });
    // Gone with the sidebar.
    if (area.current!.contains(document.activeElement)) {
      document.getElementById(CONTENT_ID)?.focus({ preventScroll: true });
    }
  };
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // While the input method composes, Escape belongs to it.
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    if (event.defaultPrevented || event.keyCode === 229) return;
    // A dialog or popover in it closes itself.
    if ((event.target as Element).closest("dialog, [popover]")) return;
    event.preventDefault();
    close();
  }

  const itemOf = (one: ChatChannel, group: string): MenuItem => ({
    id: one.id,
    label: one.name,
    text: one.name,
    group,
    sign: <ChannelSign channel={one} />,
    detail: one.unread ? t("unread", { count: one.unread }) : undefined,
  });
  // Whoever lost the workspace sees no names of it any more.
  const items =
    connection === "lost"
      ? []
      : [
          ...channels.map((one) => itemOf(one, t("channels"))),
          ...list.conversations.map((one) => itemOf(one, t("direct"))),
        ];
  const pick = (id: string) => {
    wantFocus(true);
    setThread(null);
    choose(id);
  };
  return (
    <section
      ref={area}
      data-chat-window
      aria-label={t("label")}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="bg-bg text-fg border-line rounded-box fixed right-4 bottom-4 z-20 flex h-[min(33.75rem,calc(100dvh-var(--top-bar)-1.5rem))] w-[23.75rem] flex-col overflow-hidden border shadow-lg outline-none [html:has(dialog[data-open-as=side])_&]:right-[calc(var(--panel-width)+1rem)]"
    >
      <header className="border-line flex items-center gap-1 border-b py-1 pr-1.5 pl-2">
        <div className="min-w-0 flex-1">
          <Menu
            label={t("choose")}
            look="quiet"
            searchable
            items={items}
            value={channel?.id ?? ""}
            onSelect={pick}
          >
            {channel && <ChannelSign channel={channel} />}
            <span className="min-w-0 truncate">
              {channel ? channel.name : t("choose")}
            </span>
          </Menu>
        </div>
        {channel && (
          <Link
            href={
              threadId
                ? chatThreadPath(workspaceId, channel.id, threadId)
                : chatChannelPath(workspaceId, channel.id)
            }
            prefetch={false}
            aria-label={t("openInChat")}
            data-tip={t("openInChat")}
            className={buttonClass("quiet", "square")}
            onClick={(event) => {
              if (!isPlainClick(event)) return;
              setChatWindow(account.id, workspaceId, { isOpen: false });
            }}
          >
            <Icon name="maximize" />
          </Link>
        )}
        <Button look="quiet" icon="close" label={t("close")} onClick={close} />
      </header>
      <MaxFileBytes value={maxFileBytes}>
        {channel ? (
          <Opened
            key={channel.id}
            chat={chat}
            workspaceId={workspaceId}
            account={account}
            channel={channel}
            connection={connection}
            threadId={threadId}
            onThread={(id) => setThread(id ? { of: channel.id, id } : null)}
            onGone={() => choose(null)}
          />
        ) : isChoosing && connection !== "lost" ? (
          <div
            role="menu"
            aria-label={t("choose")}
            onKeyDown={onMenuKey}
            className="min-h-0 flex-1 overflow-y-auto p-1.5"
          >
            <MenuItems items={items} onSelect={({ id }) => pick(id)} />
          </div>
        ) : (
          <p role="status" className="text-muted p-4 text-sm">
            {hasFailed ? t("failed") : t("loading")}
          </p>
        )}
      </MaxFileBytes>
    </section>
  );
}

function ChannelSign({ channel }: { channel: ChatChannel }) {
  const partner = channel.person ?? channel.agent;
  return partner ? (
    <Avatar name={channel.name} id={partner.id} agent={!!channel.agent} />
  ) : (
    <Icon
      name={channel.kind === "private" ? "lock" : "hash"}
      className="text-muted size-[1.125rem] shrink-0"
    />
  );
}

/** The messages of one conversation, with a thread over them. */
function Opened({
  chat,
  workspaceId,
  account,
  channel,
  connection,
  threadId,
  onThread,
  onGone,
}: {
  chat: WorkspaceChat;
  workspaceId: string;
  account: ChatAccount;
  channel: ChatChannel;
  connection: Parameters<typeof ConversationView>[0]["connection"];
  threadId: string | null;
  onThread: (threadId: string | null) => void;
  onGone: () => void;
}) {
  const [takesFocus] = useState(wantsFocus);
  const [isThreadChosen, setThreadChosen] = useState(false);
  const { conversation, state } = useConversation(chat, channel.id, () =>
    chat.open(channel),
  );
  const area = useRef<HTMLDivElement>(null);
  useFocusBack(area, threadId);
  useEffect(() => wantFocus(false), []);
  // Without a field to write in, the window takes the focus.
  useEffect(() => {
    if (takesFocus && !channel.canWrite) {
      area.current!.closest("section")!.focus({ preventScroll: true });
    }
  }, [takesFocus, channel.canWrite]);
  const isGone = state.status === "gone";
  useEffect(() => {
    if (isGone) onGone();
  });
  return (
    <div ref={area} className="relative flex min-h-0 flex-1">
      {conversation && (
        <ConversationView
          chat={chat}
          workspaceId={workspaceId}
          account={account}
          channel={channel}
          conversation={conversation}
          state={state}
          messageId={null}
          jumps={0}
          unread={channel.unread ?? 0}
          connection={connection}
          isCovered={threadId !== null}
          takesFocus={takesFocus}
          onThread={(id) => {
            setThreadChosen(true);
            onThread(id);
          }}
        />
      )}
      {threadId && (
        <ThreadView
          key={threadId}
          isOver
          chat={chat}
          workspaceId={workspaceId}
          account={account}
          channel={channel}
          threadId={threadId}
          root={state.messages.find(({ id }) => id === threadId) ?? null}
          replyId={null}
          jumps={0}
          connection={connection}
          takesFocus={isThreadChosen}
          onClose={() => onThread(null)}
        />
      )}
    </div>
  );
}
