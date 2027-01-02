import type { PoolClient } from "pg";
import { accountActor } from "@/lib/auth/actor";
import { query, withSharedTransaction } from "@/lib/db";
import { getInstanceSetting } from "@/lib/instance-settings";
import { errorFields, log } from "@/lib/log";
import { WORKFLOW_DIRECTORY } from "./areas";
import { readDataPath, readValue, textParts } from "./data";
import type { StepType } from "./directory";
import { plain } from "./found";
import {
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
 * Carrying out workflows, for the worker. Every step is one transaction with what it did, what it brought and what comes
 * next, so after a crash at any point a run goes on with the step that is not done yet. A run acts as the account that
 * its workflow acted for when it began, within the scope of the token, through the same operations as a person.
 * app.begin_automation_step names the workflow to the transaction, so that nothing it does sets off another one and the
 * histories know who it was.
 */

/** As app.begin_automation_step tells it. */
type Begun = {
  revision: number;
  document: Workflow;
  stepId: string;
  pass: number[];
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

const isReference = (value: unknown): value is Reference =>
  typeof value === "object" && value !== null && "id" in value;

/** What the step sees of the run and of the steps before it. */
function createStepRun(
  client: PoolClient,
  account: string,
  runId: string,
  begun: Begun,
  limits: WorkflowLimits,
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
    return parts.join("");
  };
  const run: StepRun = {
    client,
    actor: accountActor(account),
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
      return value;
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
      return "data" in value
        ? read(value.data)
        : plain("text", await text(value.text));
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

type Turn = {
  runId: string;
  account: string;
  limits: WorkflowLimits;
};

/** Runs work in the transaction of the step that is next. False when there is none for this worker. */
const inStep = (
  { runId, account, limits }: Turn,
  expected: number | null,
  work: (client: PoolClient, begun: Begun) => Promise<void>,
): Promise<boolean> =>
  withSharedTransaction(accountActor(account), async (client) => {
    const { rows } = await client.query<{ begun: Begun | null }>(
      "SELECT app.begin_automation_step($1, $2, $3) AS begun",
      [runId, limits.runs, expected],
    );
    const { begun } = rows[0]!;
    if (!begun) return false;
    await work(client, begun);
    return true;
  });

/** What comes after a step that is done, and how the log has it. */
function outcomeOf(
  { document, stepId, pass, loops }: Begun,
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
    ...goOn(document, { stepId, outlet: left ?? null, pass }, loops),
    status: "done" as const,
    ...(left !== undefined && { outlet: left }),
  };
}

/** Writes that the step failed and where the run goes on without it. */
const fail = (
  turn: Turn,
  revision: number,
  startedAt: string,
  reason: StepFailure,
) =>
  inStep(turn, revision, async (client, { document, stepId, pass, loops }) => {
    const ends = reason === "too_many_steps";
    await note(client, turn.runId, {
      status: "failed",
      reason,
      startedAt,
      ...(ends
        ? { ends }
        : goOn(document, { stepId, outlet: null, pass }, loops)),
      actions: actionsOf(document),
    });
  });

/** Carries out the step that is next. True when the run can go on with another one. */
async function carryOutStep(turn: Turn): Promise<boolean> {
  const { runId, limits } = turn;
  let seen: Begun | undefined;
  let goesOn = false;
  try {
    await inStep(turn, null, async (client, begun) => {
      seen = begun;
      const { document, stepId } = begun;
      if (begun.stepCount > limits.steps) throw new Refused("too_many_steps");
      const step = document.steps.find(({ id }) => id === stepId);
      const type = step && WORKFLOW_DIRECTORY.step(step.type);
      const handler = step && WORKFLOW_HANDLERS.step(step.type);
      if (!type || !handler) throw new Error("No such step");
      const run = createStepRun(client, turn.account, runId, begun, limits);
      const outcome = outcomeOf(
        begun,
        type,
        await handler.run(run, step.settings),
      );
      await note(client, runId, {
        ...outcome,
        startedAt: begun.now,
        actions: actionsOf(document),
      });
      goesOn = "next" in outcome && outcome.next !== null;
    });
    return goesOn;
  } catch (error) {
    const reason = error instanceof Refused ? error.reason : null;
    if (reason === null) {
      log("error", "workflow step failed", { runId, ...errorFields(error) });
    }
    // Not even begun: nothing tells yet which attempt it was.
    const revision = seen?.revision ?? null;
    if (revision === null) throw error;
    if (reason === null) {
      const { rows } = await query<{ again: boolean }>(
        "SELECT app.retry_automation_step($1, $2) AS again",
        [runId, revision],
      );
      if (rows[0]!.again) return false;
    }
    try {
      await fail(turn, revision, seen!.now, reason ?? "error");
    } catch (error) {
      log("error", "workflow run ended", { runId, ...errorFields(error) });
      await query("SELECT app.end_automation_run($1, $2)", [runId, revision]);
    }
    return false;
  }
}

/**
 * Carries out one step of the run whose turn it is, with the trigger for one that begins. False when none is due. So a
 * long run gives way to others after each of its steps, and one that waits for its time holds nothing meanwhile.
 */
export async function carryOutNextStep(): Promise<boolean> {
  const limits = await getInstanceSetting("workflows.limits");
  const { rows } = await query<{
    run: string | null;
    account: string | null;
    begins: boolean;
  }>("SELECT run, account, begins FROM app.next_automation_run($1)", [
    limits.runs,
  ]);
  if (!rows[0]) return false;
  const { run, account, begins } = rows[0];
  // One was dropped instead.
  if (run === null || account === null) return true;
  const turn = { runId: run, account, limits };
  if ((await carryOutStep(turn)) && begins) await carryOutStep(turn);
  return true;
}
