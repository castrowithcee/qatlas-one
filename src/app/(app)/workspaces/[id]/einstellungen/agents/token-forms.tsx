"use client";

import { startTransition, useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import type { TokenLimits } from "@/lib/rate-limit/values";
import { TOKEN_NAME_MAX_LENGTH } from "@/lib/tokens/name";
import { Button } from "@/app/_ui/button";
import { RadioRow } from "@/app/_ui/choice";
import { ConfirmSheet } from "@/app/_ui/confirm-sheet";
import { useDraft } from "@/app/_ui/draft";
import { Field, Notice, SubmitButton } from "@/app/_ui/form";
import { PlaceChoice, type PlaceOption } from "@/app/_ui/place-choice";
import { SecretOnce } from "@/app/_ui/secret-once";
import { Sign } from "@/app/_ui/symbol";
import { useScript } from "@/app/_ui/use-script";
import { DEFAULT_TOKEN_EXPIRY } from "@/lib/tokens/expiry";
import type { TokenAccess, TokenArea } from "@/lib/tokens/levels";
import {
  expiryError,
  ExpiryField,
  type TokenEnd,
} from "../../../../konto/tokens/expiry-field";
import {
  AccessFields,
  accessValues,
  EMPTY as SHARED_EMPTY,
  LimitFields,
  NEW_ACCESS,
  type TokenValues as Values,
} from "../../../../konto/tokens/token-fields";
import { LIMIT_FIELDS } from "../../../../konto/tokens/words";
import {
  changeTokenAction,
  createTokenAction,
  type TokenState,
} from "./actions";

export type TokenPlace = {
  id: string;
  name: string;
  /** Of a place in which the agent has a role. */
  kind?: "project" | "teamspace" | "base";
};

/** What a token is now. */
export type TokenSettings = TokenAccess & {
  id: string;
  name: string;
  version: number;
  followsAgent: boolean;
  /** Of which it gets all places, also later ones. */
  followsAreas: TokenArea[];
  places: TokenPlace[];
  limits: TokenLimits;
  end: TokenEnd;
};

type Shared = {
  workspaceId: string;
  agentId: string;
  /** The places in which the agent has a role. */
  places: TokenPlace[];
  most: Record<keyof TokenLimits, number>;
  /** In the time zone of the account. */
  today: string;
  onDone: () => void;
};

const EMPTY: Values = { ...SHARED_EMPTY, place: [], areas: [] };

/** The id under which all places of an area are chosen, beside the ids of single places. */
const allId = (area: string) => `all:${area}`;

const AREA_PLACES = {
  projects: { kind: "project", what: "Projekte" },
  knowledge: { kind: "teamspace", what: "Teamspaces" },
  bases: { kind: "base", what: "Bases" },
} as const;

/** The chosen places and whole areas. What is shown replaces them until somebody has chosen. */
function usePlaces(shown: Values, onEdit: () => void) {
  const key = JSON.stringify([shown.place, shown.areas]);
  const start = () => ({
    key,
    touched: false,
    ids: [...shown.place!, ...shown.areas!.map(allId)],
  });
  const [kept, setKept] = useState(start);
  const state = kept.touched || kept.key === key ? kept : start();
  if (state !== kept) setKept(state);
  return {
    ids: state.ids,
    toggle(id: string) {
      const ids = state.ids.includes(id)
        ? state.ids.filter((other) => other !== id)
        : [...state.ids, id];
      setKept({ ...state, ids, touched: true });
      onEdit();
    },
  };
}

function Fields({
  shown,
  places,
  gone = [],
  most,
  stored,
  today,
  end,
  refusal,
  onEdit,
}: {
  shown: Values;
  places: TokenPlace[];
  /** That the token names and the agent has no role in any more. */
  gone?: TokenPlace[];
  onEdit: () => void;
  most: Shared["most"];
  stored?: TokenLimits;
  today: string;
  /** Of a token that exists. */
  end?: TokenEnd;
  refusal: { message: string; invalid?: string[] } | null;
}) {
  const chosen = (name: string, value: string) => ({
    name,
    value,
    defaultChecked: shown[name]!.includes(value),
  });
  const scopeRefused = refusal?.invalid?.includes("scope");
  const levelsRefused = refusal?.invalid?.includes("levels");
  const choice = usePlaces(shown, onEdit);
  const t = useTranslations("frame.choice");
  const hasScript = useScript();
  const option = ({ id, name, kind }: TokenPlace): PlaceOption => ({
    id,
    name,
    field: "place",
    sign: kind && <Sign kind={kind} id={id} />,
  });
  const choose = (what: string, options: PlaceOption[], chosen: string[]) => (
    <PlaceChoice
      what={what}
      options={options}
      chosen={chosen}
      pickerClass="group-has-[option[value=none]:checked]/area:hidden"
      onToggle={choice.toggle}
    />
  );
  /** With all places of the area its single ones are neither chosen nor sent, but are remembered. */
  function chooseIn(area: TokenArea) {
    const { kind, what } = AREA_PLACES[area];
    const all = allId(area);
    const isAll = hasScript && choice.ids.includes(all);
    const options = [
      { id: all, name: t("all"), field: "areas", value: area },
      ...places
        .filter((place) => place.kind === kind)
        .map((place) => ({ ...option(place), disabled: isAll })),
    ];
    const chosen = options
      .map(({ id }) => id)
      .filter((id) => choice.ids.includes(id));
    return choose(what, options, isAll ? [all] : chosen);
  }
  const goneLeft = gone.filter(({ id }) => choice.ids.includes(id));
  return (
    <>
      <Field
        label="Wo läuft er?"
        name="name"
        defaultValue={shown.name![0]}
        placeholder="Zum Beispiel Server"
        autoComplete="off"
        maxLength={TOKEN_NAME_MAX_LENGTH}
        required
      />
      <ExpiryField
        value={shown.expiry![0]!}
        until={shown.until![0]}
        {...{ today, end }}
        error={expiryError(refusal)}
      />
      <div className="group/scope contents">
        <fieldset className="border-line rounded-box flex min-w-0 flex-col gap-1 border p-3">
          <legend className="px-1 text-sm">Gilt für</legend>
          <RadioRow
            {...chosen("scope", "all")}
            label="Alle Orte des Agent, auch künftige"
            detail="Soweit du dort dasselbe darfst wie er."
          />
          <RadioRow
            {...chosen("scope", "some")}
            label="Einzelne Orte"
            detail="Nur was du unten unter „Rechte“ wählst."
          />
          <div className="flex flex-col gap-1 group-has-[input[value=all]:checked]/scope:hidden">
            {places.length === 0 && (
              <p className="text-muted text-sm">
                Er hat noch an keinem Ort eine Rolle.
              </p>
            )}
            {goneLeft.length > 0 && (
              <>
                <p className="text-muted text-sm">
                  Dort hat der Agent keine Rolle mehr. Es bleibt im Umfang, bis
                  du es entfernst.
                </p>
                <PlaceChoice
                  what="Ohne Rolle"
                  options={gone.map(option)}
                  chosen={goneLeft.map(({ id }) => id)}
                  pick={false}
                  onToggle={choice.toggle}
                />
              </>
            )}
          </div>
          {scopeRefused && <Notice tone="error">{refusal!.message}</Notice>}
        </fieldset>
        <AccessFields
          {...{ shown, refusal }}
          workspaceAgent
          areaExtra={(area) => (
            <div className="group-has-[input[value=all]:checked]/scope:hidden">
              {chooseIn(area)}
            </div>
          )}
        />
      </div>
      <LimitFields {...{ shown, most, stored, refusal }} />
      {refusal && !scopeRefused && !levelsRefused && !expiryError(refusal) && (
        <div id="token-error">
          <Notice tone="error">{refusal.message}</Notice>
        </div>
      )}
    </>
  );
}

function Hidden({ workspaceId, agentId }: Shared) {
  return (
    <>
      <input type="hidden" name="workspaceId" value={workspaceId} />
      <input type="hidden" name="agentId" value={agentId} />
    </>
  );
}

export function CreateAgentTokenForm(props: Shared) {
  const { places, most, today, onDone } = props;
  const [state, action, pending] = useActionState(createTokenAction, null);
  const { shown, form, edit } = useDraft(
    {
      ...EMPTY,
      expiry: [DEFAULT_TOKEN_EXPIRY as string],
      ...accessValues(NEW_ACCESS),
      scope: ["all"],
    },
    {
      answer: state,
      unsaved:
        state && state.token === undefined
          ? { ...EMPTY, ...state.entered }
          : undefined,
      fields: (values) => values,
    },
  );
  if (state?.token !== undefined) {
    // Only here, in the response to the creating request.
    return (
      <>
        <SecretOnce
          secret={state.token}
          copy="Token kopieren"
          testId="new-token"
          autoFocus
        >
          {state.message}
        </SecretOnce>
        <Button look="primary" onClick={onDone}>
          Fertig
        </Button>
      </>
    );
  }
  return (
    <form {...form} action={action} className="flex flex-col gap-4">
      <Hidden {...props} />
      <Fields
        {...{ shown, places, most, today }}
        refusal={state}
        onEdit={() => edit((values) => values)}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onDone}>Abbrechen</Button>
        <SubmitButton busy={pending}>Anlegen</SubmitButton>
      </div>
    </form>
  );
}

function valuesOf(token: TokenSettings, places: TokenPlace[]): Values {
  // The server keeps these by their area. Chosen one by one as well, they would stay when the area is removed.
  const followed = places
    .filter(({ kind }) =>
      token.followsAreas.some((area) => AREA_PLACES[area].kind === kind),
    )
    .map(({ id }) => id);
  return {
    ...EMPTY,
    name: [token.name],
    expiry: ["keep"],
    ...accessValues(token),
    scope: [token.followsAgent ? "all" : "some"],
    place: token.places
      .map(({ id }) => id)
      .filter((id) => !followed.includes(id)),
    areas: token.followsAreas,
    ...Object.fromEntries(
      LIMIT_FIELDS.map(([name]) => {
        const limit = token.limits[name];
        return [name, limit === null ? [] : [String(limit)]];
      }),
    ),
  };
}

export function EditAgentTokenForm(
  props: Shared & { token: TokenSettings; onSaved: () => void },
) {
  const { token, places, most, today, onDone, onSaved } = props;
  const [state, action, pending] = useActionState(
    async (_previous: TokenState, data: FormData) => {
      const refused = await changeTokenAction(data);
      if (!refused) onSaved();
      return refused;
    },
    null,
  );
  // The answer whose question is closed.
  const [answered, setAnswered] = useState<TokenState>(null);
  const refused = state && state.token === undefined ? state : null;
  const { shown, form, edit } = useDraft(valuesOf(token, places), {
    answer: state,
    unsaved: refused ? { ...EMPTY, ...refused.entered } : undefined,
    fields: (values) => values,
  });
  const gains = state !== answered ? refused?.gains : undefined;
  const gone = token.places.filter(
    ({ id }) => !places.some((place) => place.id === id),
  );

  function confirm() {
    const data = new FormData(form.ref.current!);
    for (const { key } of gains!) data.append("confirmed", key);
    setAnswered(state);
    startTransition(() => action(data));
  }

  return (
    <>
      <form {...form} action={action} className="flex flex-col gap-4">
        <Hidden {...props} />
        <input type="hidden" name="tokenId" value={token.id} />
        <input type="hidden" name="version" value={token.version} />
        <Fields
          {...{ shown, places, gone, most, today }}
          onEdit={() => edit((values) => values)}
          end={token.end}
          stored={token.limits}
          refusal={refused && !refused.gains ? refused : null}
        />
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onDone}>Abbrechen</Button>
          <SubmitButton busy={pending}>Speichern</SubmitButton>
        </div>
      </form>
      {gains && (
        <ConfirmSheet
          title="Mehr Rechte geben"
          confirm="Rechte erweitern"
          onClose={() => setAnswered(state)}
          onConfirm={confirm}
        >
          <p>Das Token „{token.name}“ darf dann zusätzlich:</p>
          <ul className="mt-2 list-disc pl-5">
            {gains.map(({ key, text }) => (
              <li key={key}>{text}</li>
            ))}
          </ul>
        </ConfirmSheet>
      )}
    </>
  );
}
