"use client";

import { useState } from "react";
import { PlaceChoice, type PlaceOption } from "@/app/_ui/place-choice";
import { Named, Sign, type SignKind } from "@/app/_ui/symbol";
import { useScript } from "@/app/_ui/use-script";
import type { ScopeOption } from "@/lib/tokens";
import type { TokenArea } from "@/lib/tokens/levels";

/** Something in the restriction of a token that is not offered any more. name: of its input. */
export type Held = { name: string; id: string; label: string };

type Field = "project" | "teamspace" | "base" | "personal";
const AREA_FIELDS: Record<TokenArea, Field[]> = {
  projects: ["project"],
  knowledge: ["teamspace", "personal"],
  bases: ["base"],
};
const AREA_WHAT: Record<TokenArea, string> = {
  projects: "Projekte",
  knowledge: "Teamspaces und persönliche Bereiche",
  bases: "Bases",
};

type Place = {
  id: string;
  name: string;
  field: Field;
  workspaceId: string;
  archived: boolean;
  personal: boolean;
};

function placesOf(workspaces: ScopeOption[]): Place[] {
  return workspaces.flatMap((workspace) => {
    const of = (
      field: Field,
      places: {
        id: string;
        name: string;
        archived?: boolean;
        personal?: boolean;
      }[],
    ) =>
      [...places]
        .sort((a, b) => Number(!!a.personal) - Number(!!b.personal))
        .map(({ id, name, archived = false, personal = false }) => ({
          ...{ id, name, field, archived },
          workspaceId: workspace.id,
          personal: personal || field === "personal",
        }));
    return [
      ...of("project", workspace.projects),
      ...of("teamspace", workspace.teamspaces),
      ...of("base", workspace.bases),
      ...of("personal", workspace.personal),
    ];
  });
}

const PLAIN_WORDS = {
  project: ["Projekt", "Persönliches Projekt"],
  teamspace: ["Teamspace", "Teamspace"],
  base: ["Base", "Persönliche Base"],
} as const;

/** What the checkbox says without JavaScript. */
function plainOf({ id, name, field, archived, personal }: Place) {
  const old = archived ? " (archiviert)" : "";
  if (field === "personal") return name;
  const text = `${PLAIN_WORDS[field][personal ? 1 : 0]} ${name}${old}`;
  return personal ? text : <Named kind={field} id={id} name={text} />;
}

type State = {
  key: string;
  /** Once somebody has chosen, what is shown does not replace it any more. */
  touched: boolean;
  excludesPersonal: boolean;
  workspaces: string[];
  /** Workspaces in which single places are chosen. One that is removed is remembered. */
  single: string[];
  places: string[];
  /** Of held, removed. */
  dropped: string[];
};

/**
 * What a token is restricted to: which workspaces, in each all of it or single places. A workspace with single places is
 * never sent as a whole, also not when the last of them is removed.
 */
export function useScopeChoice({
  shown,
  workspaces,
  held,
  blocked,
  onEdit,
}: {
  /** By the names of the inputs. */
  shown: Record<string, string[]>;
  workspaces: ScopeOption[];
  held: Held[];
  /** Workspaces that keep the assistant of this connection out: nothing of them can be chosen anew. */
  blocked: string[];
  onEdit?: () => void;
}) {
  const hasScript = useScript();
  const places = placesOf(workspaces);
  const key = JSON.stringify([
    ...["workspace", "project", "teamspace", "base", "personal"].map(
      (name) => shown[name],
    ),
    shown.excludesPersonal,
    held.map(({ id }) => id),
  ]);
  const start = (): State => {
    const chosen = places.filter(({ id, field }) => shown[field]!.includes(id));
    const single = [...new Set(chosen.map((place) => place.workspaceId))];
    return {
      key,
      touched: false,
      excludesPersonal: shown.excludesPersonal!.length > 0,
      workspaces: workspaces
        .map(({ id }) => id)
        .filter((id) => shown.workspace!.includes(id) || single.includes(id)),
      single,
      places: chosen.map(({ id }) => id),
      dropped: [],
    };
  };
  const [kept, setKept] = useState(start);
  const state = kept.touched || kept.key === key ? kept : start();
  if (state !== kept) setKept(state);

  function change(next: Partial<State>) {
    setKept({ ...state, ...next, touched: true });
    onEdit?.();
  }
  const toggle = (list: string[], id: string) =>
    list.includes(id) ? list.filter((other) => other !== id) : [...list, id];

  /** What is chosen already stays choosable, so that saving does not drop it. */
  const isNamed = (workspaceId: string) =>
    shown.workspace!.includes(workspaceId) ||
    places.some(
      (place) =>
        place.workspaceId === workspaceId &&
        shown[place.field]!.includes(place.id),
    );

  const isSeveral = state.workspaces.length > 1;
  const nameOf = (workspaceId: string) =>
    workspaces.find(({ id }) => id === workspaceId)!.name;

  const workspaceOptions: PlaceOption[] = workspaces.map(({ id, name }) => ({
    id,
    name,
    // Without JavaScript the boxes send what they say, and places narrow their workspace.
    field: hasScript && state.single.includes(id) ? undefined : "workspace",
    sign: <Sign kind="workspace" id={id} />,
    detail: blocked.includes(id) ? "erlaubt den Assistenten nicht" : undefined,
    disabled:
      blocked.includes(id) &&
      (hasScript
        ? !isNamed(id) && !state.workspaces.includes(id)
        : !shown.workspace!.includes(id)),
    plain: (
      <>
        <Named kind="workspace" id={id} name={`Workspace ${name}`} />
        {blocked.includes(id) && (
          <span className="text-muted block">
            Dieser Workspace erlaubt den Assistenten nicht.
          </span>
        )}
      </>
    ),
  }));

  function modeOf({ id, name }: PlaceOption) {
    const isSingle = state.single.includes(id);
    const empty =
      isSingle &&
      !places.some(
        (place) => place.workspaceId === id && state.places.includes(place.id),
      );
    return (
      <div className="flex flex-col gap-1 pb-1 pl-6">
        <div
          role="group"
          aria-label={`Umfang im Workspace ${name}`}
          className="border-control rounded-control flex flex-wrap gap-1 border p-1"
        >
          {(
            [
              [false, "Alles darin"],
              [true, "Einzelne Orte"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={label}
              type="button"
              aria-pressed={isSingle === value}
              // Taking all of a workspace that keeps the assistant out would name it anew.
              disabled={
                !value &&
                blocked.includes(id) &&
                !shown.workspace!.includes(id) &&
                isSingle
              }
              onClick={() =>
                isSingle !== value &&
                change({ single: toggle(state.single, id) })
              }
              className="min-h-target rounded-control aria-pressed:bg-active flex-1 px-3 disabled:opacity-60 aria-pressed:font-semibold forced-colors:aria-pressed:outline-2"
            >
              {label}
            </button>
          ))}
        </div>
        {empty && (
          <p className="text-muted">
            Noch nichts gewählt: So gehört der Workspace nicht zum Umfang.
          </p>
        )}
      </div>
    );
  }

  const heldLeft = held.filter(
    ({ name, id }) => shown[name]!.includes(id) && !state.dropped.includes(id),
  );

  return {
    excludes: (isExcluded: boolean) => change({ excludesPersonal: isExcluded }),
    workspaces: (
      <>
        <PlaceChoice
          what="Workspaces"
          options={workspaceOptions}
          chosen={hasScript ? state.workspaces : shown.workspace!}
          onToggle={(id) =>
            change({ workspaces: toggle(state.workspaces, id) })
          }
          row={modeOf}
        />
        {heldLeft.length > 0 && (
          <div className="flex flex-col gap-1">
            <p className="text-muted text-sm">
              Das erreichst du nicht mehr. Es bleibt im Umfang, bis du es
              entfernst, und lässt sich dann nicht wieder hinzufügen.
            </p>
            <PlaceChoice
              what="Nicht mehr erreichbar"
              pick={false}
              options={heldLeft.map(({ name, id, label }) => ({
                ...{ id, field: name, name: label },
              }))}
              chosen={heldLeft.map(({ id }) => id)}
              onToggle={(id) => change({ dropped: [...state.dropped, id] })}
            />
          </div>
        )}
      </>
    ),
    area(area: TokenArea) {
      const ofArea = places.filter(({ field }) =>
        AREA_FIELDS[area].includes(field),
      );
      const offered = hasScript
        ? ofArea.filter(
            ({ workspaceId }) =>
              state.workspaces.includes(workspaceId) &&
              state.single.includes(workspaceId),
          )
        : ofArea;
      const chosen = hasScript
        ? offered.filter(({ id }) => state.places.includes(id))
        : offered.filter(({ id, field }) => shown[field]!.includes(id));
      const options: PlaceOption[] = offered.map((place) => {
        const { id, name, field, archived, personal, workspaceId } = place;
        const isChosen = state.places.includes(id);
        return {
          ...{ id, name, field },
          group: (hasScript ? isSeveral : workspaces.length > 1)
            ? nameOf(workspaceId)
            : undefined,
          sign: <Sign kind={field as SignKind} id={id} />,
          detail:
            [
              archived && "archiviert",
              personal && field !== "personal" && "persönlich",
            ]
              .filter(Boolean)
              .join(", ") || undefined,
          plain: plainOf(place),
          disabled: hasScript
            ? !isChosen &&
              ((blocked.includes(workspaceId) && !shown[field]!.includes(id)) ||
                (state.excludesPersonal && personal))
            : blocked.includes(workspaceId) && !shown[field]!.includes(id),
        };
      });
      return (
        <>
          <PlaceChoice
            what={AREA_WHAT[area]}
            options={options}
            chosen={chosen.map(({ id }) => id)}
            pick={options.length > 0}
            pickerClass="group-has-[option[value=none]:checked]/area:hidden"
            onToggle={(id) => change({ places: toggle(state.places, id) })}
          />
          {chosen.length > 0 && (
            <p className="text-muted hidden text-sm group-has-[option[value=none]:checked]/area:block">
              Ohne Zugriff nicht nutzbar, bleibt aber im Umfang.
            </p>
          )}
        </>
      );
    },
  };
}
