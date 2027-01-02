import type { PoolClient } from "pg";
import type { Actor } from "@/lib/auth/actor";
import { WORKFLOW_DIRECTORY } from "./areas";
import { readDataPath, readValue, textParts } from "./data";
import type { StepType } from "./directory";
import { plain } from "./found";
import {
  isReference,
  Refused,
  type Found,
  type Reference,
  type StepData,
  type StepFailure,
  type StepResult,
  type StepRun,
} from "./handler";
import { WORKFLOW_HANDLERS } from "./handlers";
import type { WorkflowLimits } from "./limits";
import { NEXT, type Workflow } from "./schema";
import { firstPass, goOn, repeats, type Loop, type Position } from "./way";

/**
 * One step of a run within its transaction, the same for a run that the worker carries out (run.ts) and for a test that
 * is taken back (test-run.ts).
 */

/** As app.automation_step_state tells it. */
export type Begun = {
  revision: number;
  document: Workflow;
  stepId: string;
  pass: number[];
  /** How deep the pass is that its way ends with, 0 for that of the run. */
  within: number;
  /** The trigger counts as one. */
  stepCount: number;
  placeId: string;
  workspaceId: string;
  objectType: string;
  objectId: string;
  happenedAt: string;
  accountZone: string;
  zone: string;
  now: string;
  since: string | null;
  loops: Loop[];
};

/** What a step has looked at, by what stands in its settings. */
export type Seen = {
  objects: Map<unknown, Reference>;
  values: Map<string, Found>;
  texts: Map<unknown, string>;
};
export const seeNothing = (): Seen => ({
  objects: new Map(),
  values: new Map(),
  texts: new Map(),
});

/** What the step sees of the run and of the steps before it. */
function createStepRun(
  client: PoolClient,
  actor: Actor,
  runId: string,
  begun: Begun,
  limits: WorkflowLimits,
  seen: Seen,
): StepRun {
  const results = new Map<string, { data: StepData; item: unknown }>();
  /** What stands at the path, before a field of it. */
  const at = async (raw: unknown) => {
    const path = readDataPath(raw);
    const source =
      path && begun.document.steps.find(({ id }) => id === path.stepId);
    const data =
      source &&
      WORKFLOW_DIRECTORY.step(source.type)?.data.find(
        ({ name }) => name === path.name,
      );
    if (!data) throw new Refused("object_unavailable");
    let result = results.get(source.id);
    if (!result) {
      const { rows } = await client.query<{ data: StepData; item: unknown }>(
        "SELECT data, item FROM app.automation_step_result($1, $2)",
        [runId, source.id],
      );
      result = rows[0] ?? { data: {}, item: null };
      results.set(source.id, result);
    }
    const value = (data.itemOf ? result.item : result.data[data.name]) ?? null;
    return { type: data.type, field: path.field, value };
  };
  const read = async (raw: unknown): Promise<Found> => {
    const found = await find(raw);
    seen.values.set(String(raw), found);
    return found;
  };
  const find = async (raw: unknown): Promise<Found> => {
    const { type, field, value } = await at(raw);
    if (field === null) return plain(type, value as never, begun.zone);
    const reader = isReference(value) && WORKFLOW_HANDLERS.object(value.type);
    if (!reader) throw new Refused("object_unavailable");
    return reader.read(run, value.id, field);
  };
  const text = async (template: unknown) => {
    const parts: string[] = [];
    for (const part of textParts(String(template))) {
      // What is put in is never read for data again.
      parts.push(
        "text" in part ? part.text : await (await read(part.data)).text(),
      );
    }
    const whole = parts.join("");
    seen.texts.set(template, whole);
    return whole;
  };
  const run: StepRun = {
    client,
    actor: actor,
    runId,
    place: { placeId: begun.placeId, workspaceId: begun.workspaceId },
    occasion: begun,
    zone: begun.zone,
    accountZone: begun.accountZone,
    since: begun.since ?? begun.now,
    limits,
    async object(raw) {
      const { field, value } = await at(raw);
      if (field !== null || !isReference(value)) {
        throw new Refused("object_unavailable");
      }
      seen.objects.set(raw, value);
      return value;
    },
    async objects(raw) {
      const { field, value } = await at(raw);
      const isList = Array.isArray(value);
      if (field !== null || !(isList || isReference(value))) {
        throw new Refused("object_unavailable");
      }
      if (isList) return value.filter(isReference);
      seen.objects.set(raw, value);
      return [value];
    },
    async list(raw) {
      const { field, value } = await at(raw);
      if (field !== null) return [(await read(raw)).value ?? []].flat();
      return Array.isArray(value) ? value : [];
    },
    read,
    text,
    async value(raw) {
      const value = readValue(raw);
      if (!value) throw new Refused("value_unavailable");
      if ("literal" in value) return value;
      if ("text" in value) return plain("text", await text(value.text));
      const found = await at(value.data);
      const objects =
        found.field === null ? [found.value].flat().filter(isReference) : [];
      // What a field that leads to them takes.
      return objects.length > 0
        ? plain(
            "option",
            objects.map(({ id }) => id),
          )
        : read(value.data);
    },
  };
  return run;
}

const note = (
  client: PoolClient,
  runId: string,
  what: {
    status: "running" | "done" | "failed";
    startedAt: string;
    outlet?: string;
    reason?: string;
    wakesAt?: string;
    uses?: Record<string, Reference>;
    /** It ends the run as a whole. */
    ends?: boolean;
    /** The steps that do something. */
    actions?: string[];
  } & Partial<Position> &
    Pick<StepResult, "data" | "items">,
) =>
  client.query("SELECT app.note_automation_step($1, $2)", [
    runId,
    JSON.stringify(what),
  ]);

const actionsOf = ({ steps }: Workflow) =>
  steps
    .filter(({ type }) => WORKFLOW_DIRECTORY.step(type)?.kind === "action")
    .map(({ id }) => id);

/** What comes after a step that is done, and how the log has it. */
function outcomeOf(
  { document, stepId, pass, within, loops }: Begun,
  type: StepType,
  { items, outlet, data, nothing, wakesAt }: StepResult,
) {
  const shared = { ...(data && { data }), ...(nothing && { reason: nothing }) };
  if (wakesAt !== undefined) {
    return { ...shared, status: "running" as const, wakesAt };
  }
  if (items && repeats(document, stepId, items)) {
    return {
      ...shared,
      ...firstPass(document, stepId, pass),
      status: "running" as const,
      outlet: "each",
      items,
    };
  }
  // A step with one way leaves by it, a repetition of nothing by the one after it.
  const left =
    outlet ?? (items ? "done" : type.outlets.length > 0 ? NEXT : undefined);
  return {
    ...shared,
    ...goOn(document, { stepId, outlet: left ?? null, pass, within }, loops),
    status: "done" as const,
    ...(left !== undefined && { outlet: left }),
  };
}

const settingsOf = ({ document, stepId }: Begun) =>
  document.steps.find(({ id }) => id === stepId)?.settings ?? {};

/** What the step has looked at, by the names of its settings. */
export function bySetting<T>(
  begun: Begun,
  seen: Map<unknown, T>,
): Record<string, T> {
  const named: Record<string, T> = {};
  for (const [name, raw] of Object.entries(settingsOf(begun))) {
    if (seen.has(raw)) named[name] = seen.get(raw)!;
  }
  return named;
}

type Work = {
  actor: Actor;
  runId: string;
  limits: WorkflowLimits;
  /** Takes in what the step looks at, also when it fails then. */
  seen: Seen;
  isTest?: boolean;
};

/**
 * Carries out the step that is next and writes what became of it. Returns what comes now, null at the end and while it
 * waits. A test does not wait, and tells until when it would.
 */
export async function carryOut(
  client: PoolClient,
  { actor, runId, limits, seen, isTest = false }: Work,
  begun: Begun,
): Promise<{ next: string | null; wakesAt?: string }> {
  const { document, stepId } = begun;
  if (begun.stepCount > limits.steps) throw new Refused("too_many_steps");
  const step = document.steps.find(({ id }) => id === stepId);
  const type = step && WORKFLOW_DIRECTORY.step(step.type);
  const handler = step && WORKFLOW_HANDLERS.step(step.type);
  if (!type || !handler) throw new Error("No such step");
  const run = createStepRun(client, actor, runId, begun, limits, seen);
  const work = (isTest && handler.test) || handler.run;
  const { wakesAt, ...result } = await work(run, step.settings);
  const waits = wakesAt !== undefined && { wakesAt };
  const outcome = outcomeOf(begun, type, {
    ...result,
    ...(!isTest && waits),
  });
  await note(client, runId, {
    ...outcome,
    startedAt: begun.now,
    uses: bySetting(begun, seen.objects),
    actions: actionsOf(document),
  });
  return { next: "next" in outcome ? outcome.next : null, ...waits };
}

/** Writes that the step failed and where the run goes on without it. */
export const noteFailure = (
  client: PoolClient,
  runId: string,
  begun: Begun,
  {
    startedAt,
    reason,
    seen,
  }: {
    startedAt: string;
    reason: StepFailure;
    seen: Seen;
  },
) => {
  const { document, stepId, pass, within, loops } = begun;
  return note(client, runId, {
    status: "failed",
    reason,
    startedAt,
    uses: bySetting(begun, seen.objects),
    ...(reason === "too_many_steps"
      ? { ends: true }
      : goOn(document, { stepId, outlet: null, pass, within }, loops)),
    actions: actionsOf(document),
  });
};
