"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { dateTimeFormat } from "@/i18n/formats";
import { chatPersonPath, taskPath } from "@/lib/auth/routes";
import type { PersonCard, TaskCard } from "@/lib/hover-cards/rules";
import { Avatar } from "./actor";
import { buttonClass } from "./button";
import { copyText } from "./copy-link";
import type { CardData, Shown } from "./hover-cards";
import { Icon } from "./icons";
import { placeBox } from "./place-box";
import { ShortId } from "./short-id";
import { Status } from "./status";
import { offerUndo } from "./undo";

/** The card beside what is pointed at. Loaded with the first one. */
export function HoverCard({ anchor, data }: Shown) {
  const t = useTranslations("cards");
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current!;
    element.showPopover?.();
    // At the edge it would wrap before it is measured.
    element.style.left = element.style.top = "0px";
    placeBox(element, anchor.getBoundingClientRect());
  }, [anchor, data]);
  useEffect(() => {
    // Only where the keyboard opened it does it stay while the page scrolls.
    const follow = () => {
      if (box.current) placeBox(box.current, anchor.getBoundingClientRect());
    };
    window.addEventListener("scroll", follow, true);
    return () => window.removeEventListener("scroll", follow, true);
  }, [anchor]);
  // Inside an open dialog, as everything beside a modal one can not be used.
  return createPortal(
    <div
      ref={box}
      popover="manual"
      data-hover-card
      // Focusable, so that a press in it keeps what the keyboard opened.
      tabIndex={-1}
      role="group"
      aria-label={t(data.kind === "task" ? "task" : "person")}
      onClick={(event) => event.stopPropagation()}
      className="border-control bg-surface text-fg rounded-box fixed inset-auto m-0 w-72 max-w-[calc(100vw-1rem)] overflow-y-auto border p-3 text-sm break-words shadow-(--shadow)"
    >
      <Content data={data} />
    </div>,
    anchor.closest("dialog[open]") ?? document.body,
  );
}

function Content({ data }: { data: CardData }) {
  const t = useTranslations("cards");
  if (data.kind === "task") return <Task task={data} />;
  if (data.kind === "person") return <Person person={data} />;
  return (
    <>
      <Head
        avatar={<Avatar name={data.name} agent />}
        name={data.name ? t("agentNamed", { name: data.name }) : t("agent")}
      />
      {data.owner && (
        <p className="text-muted mt-1">{t("owner", { name: data.owner })}</p>
      )}
    </>
  );
}

const Head = ({ avatar, name }: { avatar: ReactNode; name: string }) => (
  <p className="flex items-center gap-2 font-semibold">
    <span className="flex shrink-0 [&>*]:size-8 [&>*]:text-xs">{avatar}</span>
    <span className="min-w-0 wrap-anywhere">{name}</span>
  </p>
);

function Person({ person }: { person: PersonCard }) {
  const t = useTranslations("cards");
  const { email } = person;
  const role = person.role ?? (person.external ? t("guest") : null);

  async function copy() {
    const result = await copyText(email!, t("emailCopied"));
    offerUndo({
      text: result.text,
      failed: result.tone === "error",
      key: "email",
    });
  }

  return (
    <div className="flex flex-col items-start gap-1.5">
      <Head
        avatar={
          <Avatar name={person.name} id={person.id} agent={person.agent} />
        }
        name={person.name}
      />
      {person.agent && <p className="text-muted">{t("agent")}</p>}
      {person.owner && (
        <p className="text-muted">{t("owner", { name: person.owner })}</p>
      )}
      {role && <p className="text-muted">{role}</p>}
      {person.groups.length > 0 && (
        <p className="text-muted">{person.groups.join(", ")}</p>
      )}
      {email && (
        <p className="flex max-w-full items-center gap-1">
          <span className="min-w-0 wrap-anywhere">{email}</span>
          <button
            type="button"
            aria-label={t("copyEmail")}
            onClick={copy}
            className="hover:bg-active rounded-control text-muted shrink-0 cursor-pointer p-1"
          >
            <Icon name="copy" className="size-4" />
          </button>
        </p>
      )}
      {person.canWrite && (
        <Link
          href={chatPersonPath(workspaceOfPage(), person.id)}
          prefetch={false}
          className={buttonClass("primary")}
        >
          {t("write")}
        </Link>
      )}
    </div>
  );
}

/** A card of a person only opens inside a workspace. */
const workspaceOfPage = () => window.location.pathname.split("/")[2]!;

function Task({ task }: { task: TaskCard }) {
  const t = useTranslations("cards");
  const locale = useLocale();
  const { deadline, project, status } = task;
  const due =
    deadline &&
    ("at" in deadline
      ? dateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date(deadline.at))
      : dateTimeFormat(locale, {
          dateStyle: "medium",
          timeZone: "UTC",
        }).format(new Date(deadline.date)));
  const facts: [string, string | null][] = [
    [t("assignee"), task.assignee],
    [t("deadline"), due],
    [
      t("priority"),
      task.priority === "none" ? null : t(`priorities.${task.priority}`),
    ],
    [t("project"), project?.name ?? null],
  ];
  return (
    <div className="flex flex-col items-start gap-1.5">
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <ShortId id={task.shortId} copy />
        {status && <Status {...status} />}
      </div>
      {project ? (
        <Link
          href={taskPath(task.workspaceId, project.id, task.id)}
          prefetch={false}
          className="font-semibold wrap-anywhere hover:underline"
        >
          {task.title}
        </Link>
      ) : (
        <p className="font-semibold wrap-anywhere">{task.title}</p>
      )}
      <dl className="grid w-full grid-cols-[6rem_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        {facts.map(
          ([name, value]) =>
            value && (
              <div key={name} className="contents">
                <dt className="text-muted">{name}</dt>
                <dd className="wrap-anywhere">{value}</dd>
              </div>
            ),
        )}
      </dl>
      {task.excerpt && (
        <p className="text-muted line-clamp-4 whitespace-pre-line">
          {task.excerpt}
        </p>
      )}
    </div>
  );
}
