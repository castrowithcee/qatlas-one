import type { PoolClient } from "pg";
import type { Actor } from "@/lib/auth/actor";
import { unlessProtected, type Protected } from "@/lib/bases/shared";
import { withActingAccount, withRollback } from "@/lib/db";
import type { FieldValue } from "@/lib/fields/value";
import { getInstanceSetting } from "@/lib/instance-settings";
import { errorFields, log } from "@/lib/log";
import { objectType } from "@/lib/notifications/workflow-steps";
import { WORKFLOW_DIRECTORY } from "./areas";
import { checkWorkflow, type Finding } from "./check";
import { checkSteps } from "./check-steps";
import { objectOfTrigger } from "./directory";
import { Refused, type Reference, type StepFailure } from "./handler";
import type { WorkflowLimits } from "./limits";
import { createNaming, type ShownData, type ShownObject } from "./named";
import { selectDocuments, selectState, type WorkflowPlace } from "./operations";
import type { WorkflowReason } from "./reasons";
import { selectStepRows, type WorkflowRunStep } from "./runs";
import type { Workflow } from "./schema";
import {
  bySetting,
  carryOut,
  noteFailure,
  seeNothing,
  type Begun,
} from "./step";
import { refuseWorkflows, selectPlace, type WorkflowRefusal } from "./write";

/**
 * What a workflow would do with an object, without doing it. Its steps are carried out as in a run but in one
 * transaction that is taken back, for who asks and within the rights of its token. So it tells what a run would, and
 * app.refuse_kept_test sees to it that none of it is ever kept.
 */

/** Until the end it holds what it changes, and somebody may wait for that. */
const MAX_TEST_STEPS = 200;
const MAX_TEST_MS = 5_000;
const STATEMENT_MS = 3_000;
const LOCK_MS = 1_000;

/** One step of a test, with what it read and the texts that it made of it. */
export type TestedStep = Omit<
  WorkflowRunStep,
  "number" | "startedAt" | "finishedAt" | "durationMs" | "status"
> & {
  /** stopped: a repetition that the test did not get to the end of. */
  status: "done" | "failed" | "stopped";
  /** Until when it would wait. */
  wakesAt: string | null;
  values: { data: string; value: FieldValue; text: string }[];
  texts: Record<string, string>;
};

/** Why it was given up before its end. */
export type TestStop = "too_many_steps" | "too_long";

export type TestWorkflowResult =
  | {
      status: "tested";
      outcome: "done" | "failed" | "stopped";
      /** Of what failed first. */
      reason: WorkflowReason | null;
      stop: TestStop | null;
      /** What was tested. */
      source: "draft" | "published";
      steps: TestedStep[];
    }
  | WorkflowRefusal
  | Protected
  | { status: "incomplete"; findings: Finding[]; document: Workflow }
  | { status: "unusable"; stepId: string; message: string }
  /** What sets it off is of another type, null for none. */
  | { status: "unfit_object"; wanted: string | null };

type Tested = Extract<TestWorkflowResult, { status: "tested" }>;

/** A step that waited too long for others, or took too long itself. */
const isTooSlow = (error: unknown) =>
  ["55P03", "57014"].includes((error as { code?: string }).code ?? "");

type Told = Pick<TestedStep, "values" | "texts" | "wakesAt">;

/** Carries out one step and returns what it looked at. A string when the test ends with it. */
async function tryStep(
  client: PoolClient,
  work: { actor: Actor; runId: string; limits: WorkflowLimits },
  begun: Begun,
): Promise<Told | TestStop> {
  const seen = seeNothing();
  const tell = async (wakesAt: string | null): Promise<Told> => {
    const values: Told["values"] = [];
    for (const [data, found] of seen.values) {
      values.push({ data, value: found.value, text: await found.text() });
    }
    return { wakesAt, values, texts: bySetting(begun, seen.texts) };
  };
  await client.query("SAVEPOINT step");
  try {
    const { wakesAt } = await carryOut(
      client,
      { ...work, seen, isTest: true },
      begun,
    );
    const told = await tell(wakesAt ?? null);
    await client.query("RELEASE SAVEPOINT step");
    return told;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT step");
    if (isTooSlow(error)) return "too_long";
    let reason: StepFailure = "error";
    if (error instanceof Refused) ({ reason } = error);
    else log("error", "workflow test failed", errorFields(error));
    await noteFailure(client, work.runId, begun, {
      ...{ startedAt: begun.now, reason, seen },
    });
    await client.query("SAVEPOINT told");
    try {
      return await tell(null);
    } catch {
      // What it read can be what it failed for, and then it has no text either.
      await client.query("ROLLBACK TO SAVEPOINT told");
      return { wakesAt: null, values: [], texts: {} };
    }
  }
}

async function carryOutTest(
  client: PoolClient,
  actor: Actor,
  {
    workflowId,
    document,
    about,
  }: { workflowId: string; document: Workflow; about: Reference },
): Promise<Omit<Tested, "source">> {
  const limits = await getInstanceSetting("workflows.limits");
  await client.query(
    "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
    [String(LOCK_MS), String(STATEMENT_MS)],
  );
  const { rows } = await client.query<{ id: string }>(
    "SELECT app.begin_automation_test($1, $2, $3, $4) AS id",
    [workflowId, document.steps[0]!.id, objectType(about), about.id],
  );
  const runId = rows[0]!.id;
  const until = Date.now() + MAX_TEST_MS;
  const told: Told[] = [];
  let stop: TestStop | null = null;
  while (stop === null) {
    const { rows } = await client.query<{ step: Omit<Begun, "document"> }>(
      "SELECT app.next_automation_test_step($1) AS step",
      [runId],
    );
    if (!rows[0]?.step) break;
    if (told.length === MAX_TEST_STEPS) stop = "too_many_steps";
    else if (Date.now() > until) stop = "too_long";
    else {
      const begun = { ...rows[0].step, document };
      const step = await tryStep(client, { actor, runId, limits }, begun);
      if (typeof step === "string") stop = step;
      else told.push(step);
    }
  }

  const steps = await selectStepRows(client, runId, {
    ...{ limit: MAX_TEST_STEPS, after: null },
  });
  const naming = createNaming();
  for (const { uses, data } of steps) {
    naming.want(uses);
    naming.want(data);
  }
  await naming.find(client);
  const failed = steps.find(({ status }) => status === "failed");
  return {
    status: "tested",
    outcome: stop ? "stopped" : failed ? "failed" : "done",
    reason: failed?.reason ?? null,
    stop,
    // In the same order, each with one line.
    steps: steps.map(
      ({ stepId, pass, status, outlet, reason, passCount, ...step }, at) => ({
        ...{ stepId, pass, outlet, reason, passCount },
        status: status === "done" || status === "failed" ? status : "stopped",
        uses: naming.showAll(step.uses),
        data: naming.showAll(step.data),
        ...told[at]!,
      }),
    ),
  };
}

const isShown = (value: unknown): value is ShownObject =>
  typeof value === "object" && value !== null && "state" in value;
const objectsIn = (data: ShownData): ShownObject[] =>
  Object.values(data).flatMap((value) =>
    isShown(value)
      ? [value]
      : typeof value === "object" && value !== null && "items" in value
        ? (value as { items: ShownObject[] }).items
        : [],
  );

/**
 * What is not there once the test is taken back would have been made by it, so its id leads nowhere. Something else keeps
 * the short id that it has: a test numbers nothing for good.
 */
async function markNew(actor: Actor, steps: TestedStep[]): Promise<void> {
  const shown = steps
    .flatMap(({ uses, data }) => [...objectsIn(uses), ...objectsIn(data)])
    .filter((object) => object.state === "visible");
  const naming = createNaming();
  for (const { type, id } of shown) naming.want({ object: { type, id } });
  await withActingAccount(actor, (client) => naming.find(client));
  for (const object of shown) {
    const now = naming.show(object);
    if (now.state === "visible") {
      if ("shortId" in now) Object.assign(object, { shortId: now.shortId });
      continue;
    }
    const { type, title } = object;
    for (const key of Object.keys(object)) {
      delete (object as Record<string, unknown>)[key];
    }
    Object.assign(object, { type, state: "new", id: null, title });
  }
}

/** Needs what changing the workflow needs. Tests the draft, or what runs when there is none. */
export async function testWorkflow(
  actor: Actor,
  { kind, id: placeId }: WorkflowPlace,
  id: string,
  about: Reference,
): Promise<TestWorkflowResult> {
  const result = await unlessProtected(
    withRollback<TestWorkflowResult>(actor, async (client) => {
      const refused = await refuseWorkflows(client, kind, placeId, "write");
      if (refused) return refused;
      if (!(await selectState(client, placeId, id))) {
        return { status: "not_found" };
      }
      const { draft, published } = await selectDocuments(client, id);
      const document = (draft ?? published)!;
      const findings = checkWorkflow(document, kind, WORKFLOW_DIRECTORY);
      if (findings.length > 0) {
        return { status: "incomplete", findings, document };
      }
      const place = await selectPlace(client, placeId);
      const checked = await checkSteps({ client, actor, place }, document);
      if (!("ok" in checked)) return { status: "unusable", ...checked };
      const wanted = objectOfTrigger(
        WORKFLOW_DIRECTORY,
        checked.ok.steps[0]!.type,
      );
      if (about.type !== wanted) return { status: "unfit_object", wanted };
      const tested = await carryOutTest(client, actor, {
        ...{ workflowId: id, document: checked.ok, about },
      });
      return { ...tested, source: draft ? "draft" : "published" };
    }),
  );
  if (result.status === "tested") await markNew(actor, result.steps);
  return result;
}
