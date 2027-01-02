"use client";

import { Fragment, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslations } from "next-intl";
import { Button } from "./button";
import { Check } from "./choice";
import type { Option } from "./option";
import { OptionPopover } from "./option-popover";
import { Disclosure } from "./section";
import { useScript } from "./use-script";

export type PlaceOption = Option & {
  /** The name of the input that sends it once it is chosen. Without one nothing is sent for it. */
  field?: string;
  /** The value of that input, by default the id. */
  value?: string;
  /** What the checkbox says without JavaScript, by default the name. */
  plain?: ReactNode;
};

/** A longer list of chosen ones is folded away and says how many there are. */
const FOLD_FROM = 6;

/**
 * Chooses several places: a searchable list that stays open, and below it only what is chosen. Without JavaScript every
 * place is a checkbox instead.
 */
export function PlaceChoice({
  what,
  options,
  chosen,
  onToggle,
  pick = true,
  pickerClass = "",
  row,
}: {
  /** What is chosen, such as the plural of a kind. */
  what: string;
  /** All of them, those of one group side by side. */
  options: readonly PlaceOption[];
  /** The ids of the chosen ones. */
  chosen: readonly string[];
  /** Adds or takes away. */
  onToggle: (id: string) => void;
  /** False where nothing can be added. */
  pick?: boolean;
  /** For the button that opens the list, to hide it. */
  pickerClass?: string;
  /** Below the name of a chosen one. */
  row?: (option: PlaceOption) => ReactNode;
}) {
  const t = useTranslations("frame.choice");
  const hasScript = useScript();
  const [isOpen, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);

  if (!hasScript) {
    return (
      <div className="flex flex-col">
        {options.map((option, at) => (
          <Fragment key={option.id}>
            {option.group && option.group !== options[at - 1]?.group && (
              <p className="text-faint text-xs">{option.group}</p>
            )}
            <Check
              name={option.field}
              value={option.value ?? option.id}
              defaultChecked={chosen.includes(option.id)}
              disabled={option.disabled}
            >
              {option.plain ?? option.name}
            </Check>
          </Fragment>
        ))}
      </div>
    );
  }

  const listed = options.filter(({ id }) => chosen.includes(id));

  function close() {
    const active = document.activeElement;
    if (!active || active === document.body || root.current?.contains(active)) {
      opener.current?.focus();
    }
    setOpen(false);
  }

  /** Takes a chosen one away and leaves the focus close to where it was. */
  function remove(id: string, at: number) {
    flushSync(() => onToggle(id));
    const left =
      root.current?.querySelectorAll<HTMLButtonElement>("[data-remove]");
    (left?.[Math.min(at, left.length - 1)] ?? opener.current)?.focus();
  }

  const list = (
    <ul
      aria-label={t("chosen", { what })}
      className="flex min-w-0 flex-col gap-1"
    >
      {listed.map((option, at) => (
        <li key={option.id} className="flex min-w-0 flex-col">
          {option.group && option.group !== listed[at - 1]?.group && (
            <p className="text-faint text-xs">{option.group}</p>
          )}
          <div className="min-h-target flex min-w-0 items-center gap-2">
            {option.sign}
            <span className="min-w-0 flex-1 wrap-anywhere">
              {option.name}
              {option.detail && (
                <span className="text-muted"> ({option.detail})</span>
              )}
            </span>
            <Button
              look="quiet"
              icon="close"
              label={t("remove", { name: option.name })}
              data-remove
              onClick={() => remove(option.id, at)}
            />
          </div>
          {row?.(option)}
        </li>
      ))}
    </ul>
  );

  return (
    <div ref={root} className="flex min-w-0 flex-col items-start gap-1 text-sm">
      {listed.map(
        (option) =>
          option.field && (
            <input
              key={option.id}
              type="hidden"
              name={option.field}
              value={option.value ?? option.id}
            />
          ),
      )}
      {pick && (
        <div className={pickerClass}>
          <button
            ref={opener}
            type="button"
            aria-haspopup="listbox"
            aria-expanded={isOpen}
            onClick={() => setOpen(!isOpen)}
            className="border-control bg-bg rounded-control min-h-target hover:bg-raise border px-3 py-1 font-[550]"
          >
            {t("choose", { what })}
          </button>
          {isOpen && (
            <OptionPopover
              label={what}
              options={options}
              chosen={chosen}
              multiple
              anchor={() => opener.current!.getBoundingClientRect()}
              onPick={onToggle}
              onClose={close}
            />
          )}
        </div>
      )}
      {listed.length >= FOLD_FROM ? (
        <div className="w-full">
          <Disclosure
            summary={t("count", { count: listed.length })}
            summaryClass="flex text-sm"
          >
            {list}
          </Disclosure>
        </div>
      ) : (
        listed.length > 0 && <div className="w-full">{list}</div>
      )}
    </div>
  );
}
