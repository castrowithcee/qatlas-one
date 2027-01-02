"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { API_V1_PREFIX, SEARCH_PATH } from "@/lib/auth/routes";
import type { PersonHit, SearchCount } from "@/lib/search";
import type { SearchKind } from "@/lib/search/kinds";
import { SEARCH_MAX_LENGTH } from "@/lib/search/language";
import { Button, buttonClass } from "../button";
import { dayOf } from "../chat/message-rows";
import { Icon } from "../icons";
import { Sheet } from "../sheet";
import { countText, searchQuery, SHOWN_KINDS, sumCounts } from "./address";
import {
  HitIcon,
  HitLink,
  HitPath,
  HitTitle,
  sentText,
  type ShownHit,
} from "./hit";
import { openHit, PersonHitBody } from "./person-hit";
import { isPerson, shownPerson, type AnyHit } from "./shown-person";
import { Marked } from "./marked";
import { isPlainClick } from "./plain-click";
import {
  scopeFilters,
  scopeParams,
  useOpenPlace,
  type SearchScope,
} from "./scope";
import { TYPING_MS } from "./use-search-address";

const LIMIT = 7;

/** What came back for one term in one scope. */
type Answer = {
  term: string;
  scope?: SearchScope;
  hits: AnyHit[];
  total: SearchCount;
};

const PROBLEMS: Record<number, string> = {
  401: "Deine Sitzung ist abgelaufen. Lade die Seite neu, um dich wieder anzumelden.",
  429: "Gerade zu viele Suchanfragen. Warte einen Moment und tippe dann weiter.",
};
const UNREACHABLE =
  "Die Suche ist gerade nicht erreichbar. Versuche es gleich noch einmal.";

/**
 * The hits for what is typed, over the API: server actions run one after another and could not be
 * given up. Every new term gives up the request before it, whose answer is then never shown.
 */
function useHits(
  term: string,
  projectId: string | undefined,
  scope: SearchScope | undefined,
) {
  const [answer, setAnswer] = useState<Answer>();
  const [failed, setFailed] = useState<
    Pick<Answer, "term" | "scope"> & { text: string }
  >();
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    async function load() {
      const query = new URLSearchParams({
        limit: String(LIMIT),
        ...scopeParams(scope),
        kind: SHOWN_KINDS.join(","),
        ...(term && { q: term, people: "true", writableOnly: "true" }),
        ...(projectId && { project: projectId }),
      });
      const response = await fetch(`${API_V1_PREFIX}search?${query}`, {
        signal,
      }).catch(() => null);
      const body = response?.ok
        ? await response.json().catch(() => null)
        : null;
      if (signal.aborted) return;
      if (!body) {
        const text = PROBLEMS[response?.status ?? 0] ?? UNREACHABLE;
        setFailed({ term, scope, text });
        return;
      }
      setFailed(undefined);
      const people = body.people as
        { data: PersonHit[]; count: SearchCount } | undefined;
      const { count, more } = sumCounts(
        body.counts as Record<SearchKind, SearchCount>,
        SHOWN_KINDS,
      );
      setAnswer({
        term,
        scope,
        hits: [
          ...(people?.data ?? []).map(shownPerson),
          ...(body.data as ShownHit[]),
        ].slice(0, LIMIT),
        total: {
          count: count + (people?.count.count ?? 0),
          more: more || (people?.count.more ?? false),
        },
      });
    }
    // What changed last is there without waiting.
    const timer = setTimeout(load, term ? TYPING_MS : 0);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [term, projectId, scope]);
  const isFor = (one?: Pick<Answer, "term" | "scope">) =>
    one?.term === term && one.scope === scope;
  const problem = isFor(failed) ? failed!.text : undefined;
  return {
    /** The last ones that came, which may belong to an earlier term. */
    answer: problem ? undefined : answer,
    fresh: !problem && isFor(answer),
    problem,
  };
}

export function QuickSearch({
  projectId,
  scope,
  onScope,
  withWorkspace,
  onClose,
}: {
  /** Where it was opened, so that a number alone opens a task of it. */
  projectId?: string;
  /** What it is narrowed to, nothing for everything. */
  scope?: SearchScope;
  onScope: (scope?: SearchScope) => void;
  /** Whether there is more than one workspace to tell apart. */
  withWorkspace: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const listId = useId();
  const [text, setText] = useState("");
  const [today] = useState(() => dayOf(new Date()));
  const term = text.trim();
  const { answer, fresh, problem } = useHits(term, projectId, scope);
  const here = useOpenPlace();
  /** Offered as the first option, above the hits. */
  const narrower = scope ? undefined : here;
  const hits = answer?.hits ?? [];
  const before = narrower ? 1 : 0;
  const rows = hits.map((hit, n) => ({ hit, index: before + n }));
  const count = before + hits.length;
  const [chosen, setChosen] = useState<{ answer?: Answer; at: number }>();
  // A new answer starts at its first hit again.
  const at =
    chosen && chosen.answer === answer && chosen.at < count
      ? chosen.at
      : hits.length > 0
        ? before
        : -1;
  const input = useRef<HTMLInputElement>(null);
  const optionId = (index: number) => `${listId}-${index}`;
  const option = (index: number) => document.getElementById(optionId(index));
  const searchPath =
    SEARCH_PATH +
    searchQuery({
      text: term,
      tab: null,
      filters: scope ? scopeFilters(scope) : {},
      titleOnly: false,
    });

  function choose(index: number) {
    setChosen({ answer, at: index });
    option(index)?.scrollIntoView({ block: "nearest" });
  }
  function narrow(next?: SearchScope) {
    setChosen(undefined);
    onScope(next);
    // What was used for it goes away.
    input.current!.focus();
  }
  // A click with a key held opens a new tab, and the search stays.
  const follow = (event: MouseEvent) => {
    if (isPlainClick(event)) onClose();
  };

  function onKeyDown(event: KeyboardEvent) {
    const { key, ctrlKey, metaKey, shiftKey, altKey } = event;
    if (event.nativeEvent.isComposing) return;
    if (key === "Enter") {
      event.preventDefault();
      if (ctrlKey || metaKey) {
        onClose();
        router.push(searchPath);
      } else if (narrower && at === 0) {
        narrow(narrower);
      } else if (fresh) {
        openHit(option(at));
      }
      return;
    }
    if (ctrlKey || metaKey || shiftKey || altKey) return;
    // Not while the key is held to delete the text.
    if (key === "Backspace" && scope && !event.repeat) {
      const { selectionStart, selectionEnd } = input.current!;
      if (selectionStart === 0 && selectionEnd === 0) {
        event.preventDefault();
        narrow();
      }
      return;
    }
    const next = { ArrowDown: at + 1, ArrowUp: at - 1 }[key];
    if (next === undefined) return;
    event.preventDefault();
    if (next >= 0 && next < count) choose(next);
  }

  const none = answer && hits.length === 0;
  const label = scope ? `In ${scope.name} suchen` : "Alles durchsuchen";
  return (
    <Sheet
      wide
      title="Suchen"
      onClose={onClose}
      head={
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Icon name="search" className="text-muted size-5" />
          {scope && (
            <button
              type="button"
              aria-label={`In: ${scope.name}, Eingrenzung entfernen`}
              data-tip="Überall suchen"
              onClick={() => narrow()}
              className="bg-accent-soft text-accent rounded-control min-h-target inline-flex max-w-[45%] shrink-0 items-center gap-1.5 px-2 text-[0.8125rem] font-[550]"
            >
              <span className="truncate">In: {scope.name}</span>
              <Icon name="close" className="size-3.5 shrink-0" />
            </button>
          )}
          <input
            ref={input}
            data-autofocus
            value={text}
            role="combobox"
            aria-label={label}
            aria-expanded={count > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={at >= 0 ? optionId(at) : undefined}
            placeholder={scope ? "Suchen" : label}
            autoComplete="off"
            enterKeyHint="go"
            maxLength={SEARCH_MAX_LENGTH}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onKeyDown}
            className="placeholder:text-faint min-h-12 min-w-0 flex-1 bg-transparent text-base outline-none"
          />
        </div>
      }
      footer={
        <div className="flex w-full flex-wrap items-center gap-x-3.5 gap-y-2">
          <span className="text-faint flex gap-3.5 text-xs max-md:hidden">
            <span>
              <Key>↑</Key> <Key>↓</Key> wählen
            </span>
            <span>
              <Key>↵</Key> öffnen
            </span>
          </span>
          <Link
            href={searchPath}
            prefetch={false}
            onClick={follow}
            className={`${buttonClass()} ml-auto`}
          >
            {fresh && term && answer!.total.count > 0
              ? `Alle ${countText(answer!.total)} Treffer und Filter`
              : "Suche mit Filtern öffnen"}
          </Link>
        </div>
      }
    >
      <p role="status" className="sr-only">
        {fresh &&
          (none
            ? "Nichts gefunden"
            : `${countText(answer!.total)} Treffer, ${hits.length} angezeigt`)}
      </p>
      <div aria-busy={!fresh && !problem} className="min-h-[min(20rem,40dvh)]">
        <ul id={listId} role="listbox" aria-label="Treffer">
          {narrower && (
            <li
              id={optionId(0)}
              role="option"
              aria-selected={at === 0}
              onPointerMove={(event) => {
                if (event.pointerType === "mouse" && at !== 0) {
                  setChosen({ answer, at: 0 });
                }
              }}
              onClick={() => narrow(narrower)}
              className="rounded-box aria-selected:bg-raise min-h-target flex cursor-pointer items-center gap-3 px-2 py-2"
            >
              <Icon name="search" className="text-muted size-4 shrink-0" />
              <span className="min-w-0 wrap-anywhere">
                Nur in {narrower.name} suchen
              </span>
            </li>
          )}
          {answer && !answer.term && hits.length > 0 && (
            <li
              role="presentation"
              className="text-muted px-2 py-1 text-[0.8125rem]"
            >
              Zuletzt geändert
            </li>
          )}
          {rows.map(({ hit, index }) => (
            <li
              key={hit.id}
              id={optionId(index)}
              role="option"
              aria-selected={index === at}
              onPointerMove={(event) => {
                if (event.pointerType === "mouse" && index !== at) {
                  setChosen({ answer, at: index });
                }
              }}
              onClick={(event) => {
                // Does the same as Enter also beside the links.
                if (!(event.target as Element).closest("a")) {
                  openHit(event.currentTarget);
                }
              }}
              className="rounded-box aria-selected:bg-raise min-h-target relative flex cursor-pointer gap-3 px-2 py-2"
            >
              {isPerson(hit) ? (
                <PersonHitBody
                  hit={hit}
                  withWorkspace={withWorkspace}
                  toWrite
                  tabIndex={-1}
                  onClick={follow}
                />
              ) : (
                <>
                  <HitIcon hit={hit} />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-baseline gap-x-3">
                      <HitLink
                        hit={hit}
                        data-hit={hit.id}
                        tabIndex={-1}
                        onClick={follow}
                        className="min-w-0 flex-1 basis-40 font-semibold wrap-anywhere after:absolute after:inset-0"
                      >
                        <HitTitle hit={hit} />
                      </HitLink>
                      <span className="text-faint text-xs wrap-anywhere">
                        <HitPath hit={hit} withWorkspace={withWorkspace} />
                        {hit.message &&
                          `, ${sentText(hit.message.sentAt, today)}`}
                      </span>
                    </div>
                    {hit.excerpt && (
                      <span className="text-muted line-clamp-1 text-[0.8125rem] wrap-anywhere">
                        <Marked {...hit.excerpt} />
                      </span>
                    )}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
        {problem && <p className="text-muted p-3">{problem}</p>}
        {none && (
          <div className="flex flex-col items-start gap-2 p-3">
            <p className="text-muted">
              {!answer.term
                ? "Noch nichts da."
                : answer.scope
                  ? "Hier ist nichts zu finden."
                  : "Nichts gefunden. In der vollen Suche kannst du auch im Papierkorb suchen."}
            </p>
            {answer.scope && scope && (
              <Button onClick={() => narrow()}>Überall suchen</Button>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}

function Key({ children }: { children: string }) {
  return (
    <kbd className="border-line bg-raise rounded-[0.3125rem] border px-1.5 font-sans text-[0.6875rem]">
      {children}
    </kbd>
  );
}
