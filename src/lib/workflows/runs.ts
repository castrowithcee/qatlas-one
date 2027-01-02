import type { PoolClient } from "pg";
import { isId } from "@/lib/automations/rules";
import type { Actor } from "@/lib/auth/actor";
import type { Protected } from "@/lib/bases/shared";
import { withActingAccount } from "@/lib/db";
import type { VersionConflict } from "@/lib/db/version";
import { instant, personSql } from "@/lib/tasks/sql";
import type { Reference, StepData } from "./handler";
import { createNaming, type ShownData, type ShownObject } from "./named";
import { selectState, type WorkflowPlace } from "./operations";
import { RUN_STATES, type RunState, type WorkflowReason } from "./reasons";
import {
  refuseWorkflows,
  writingWorkflow,
  type WorkflowRefusal,
} from "./write";

/**
 * The log of workflows, for who manages the place: what set a run off, which way it took and why it ended. An object is
 * named only to who may read it, and nothing that it holds is in the log. A run is kept for 30 days after its end.
 */

/** What the database knows of each state, written so that it can use its index. */
const IN_STATE: Record<RunState, string> = {
  queued: "r.status = 'waiting' AND NOT r.is_begun",
  running: "r.status = 'waiting' AND r.is_begun AND r.wakes_at IS NULL",
  waiting: "r.status = 'waiting' AND r.is_begun AND r.wakes_at IS NOT NULL",
  done: "r.status = 'done'",
  failed: "r.status = 'failed'",
  canceled: "r.status = 'canceled'",
};

export type WorkflowRun = {
  id: string;
  status: RunState;
  reason: WorkflowReason | null;
  /** The type of the trigger that set it off, null when it is not known any more. */
  trigger: string | null;
  object: ShownObject;
  /** Who pressed the button, null for other triggers. */
  pressedBy: { id: string; name: string } | null;
  pressedByToken: string | null;
  /** When it was set off. */
  happenedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** From its start, or from when somebody let it go on, until its end. Null before. */
  durationMs: number | null;
  /** Until when it waits. */
  wakesAt: string | null;
  /** The published version that it goes through. Null before it begins. */
  workflowVersion: number | null;
  stepCount: number;
  /** When and by whom it was last let go on after it had failed. */
  repeatedAt: string | null;
  repeatedBy: { id: string; name: string } | null;
  repeatable: boolean;
  /** Needed to let it go on. */
  version: number;
};

const DURATION = (from: string, until: string) =>
  `round(extract(epoch FROM ${until} - ${from}) * 1000)::bigint::double precision`;
const TRIGGER_OF = `(SELECT CASE WHEN r.number IS NULL AND r.status <> 'waiting' THEN NULL
               WHEN r.number IS NULL OR r.number = a.published_number THEN a.published #>> '{steps,0,type}'
               ELSE (SELECT v.document #>> '{steps,0,type}' FROM automation_version v
                      WHERE v.automation_id = a.id AND v.number = r.number) END
     FROM automation a WHERE a.id = r.automation_id)`;
const RUN_SQL = `r.id, r.seq::text AS seq,
  CASE ${RUN_STATES.map((state) => `WHEN ${IN_STATE[state]} THEN '${state}'`).join(" ")} END AS status,
  r.reason, ${TRIGGER_OF} AS trigger,
  json_build_object('type', CASE r.object_type WHEN 'base_entry' THEN 'entry' ELSE r.object_type END, 'id', r.object_id) AS object,
  ${personSql("r.pressed_by")} AS "pressedBy", r.pressed_token_name AS "pressedByToken",
  ${instant("r.happened_at")} AS "happenedAt", ${instant("r.began_at")} AS "startedAt",
  ${instant("r.finished_at")} AS "finishedAt",
  ${DURATION("COALESCE(r.repeated_at, r.began_at)", "r.finished_at")} AS "durationMs",
  ${instant("r.wakes_at")} AS "wakesAt", r.number AS "workflowVersion", r.step_count AS "stepCount",
  ${instant("r.repeated_at")} AS "repeatedAt", ${personSql("r.repeated_by")} AS "repeatedBy",
  r.status = 'failed' AND r.is_begun AS repeatable, r.revision AS version`;

type Row = Omit<WorkflowRun, "object"> & { object: Reference; seq: string };

async function named(client: PoolClient, rows: Row[]): Promise<WorkflowRun[]> {
  const naming = createNaming();
  for (const { object } of rows) naming.want({ object });
  await naming.find(client);
  return rows.map(({ seq, object, ...run }) => {
    void seq;
    return { ...run, object: naming.show(object) };
  });
}

/** Runs work for who reads the log of a workflow of the place. */
const reading = <T>(
  actor: Actor,
  { kind, id: placeId }: WorkflowPlace,
  id: string,
  work: (client: PoolClient) => Promise<T | WorkflowRefusal>,
): Promise<T | WorkflowRefusal> =>
  withActingAccount<T | WorkflowRefusal>(actor, async (client) => {
    const refused = await refuseWorkflows(client, kind, placeId, "read");
    if (refused) return refused;
    return (await selectState(client, placeId, id))
      ? work(client)
      : { status: "not_found" };
  });

export type RunCursor = { seq: string };
export type ListWorkflowRunsResult =
  | { status: "ok"; items: WorkflowRun[]; next: RunCursor | null }
  | WorkflowRefusal;

/** The last one that was set off first. */
export const listWorkflowRuns = (
  actor: Actor,
  place: WorkflowPlace,
  id: string,
  {
    limit,
    after,
    state,
  }: { limit: number; after: RunCursor | null; state?: RunState | undefined },
): Promise<ListWorkflowRunsResult> =>
  reading<ListWorkflowRunsResult>(actor, place, id, async (client) => {
    const { rows } = await client.query<Row>(
      `SELECT ${RUN_SQL} FROM automation_run r
        WHERE r.automation_id = $1 AND ($2::bigint IS NULL OR r.seq < $2)
          ${state ? `AND ${IN_STATE[state]}` : ""}
        ORDER BY r.seq DESC LIMIT $3`,
      [id, after?.seq ?? null, limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      status: "ok",
      items: await named(client, page),
      next: rows.length > limit ? { seq: page.at(-1)!.seq } : null,
    };
  });

export type RunFailure = {
  stepId: string;
  pass: number[];
  reason: WorkflowReason;
};
const MAX_FAILURES = 20;

async function selectRun(client: PoolClient, id: string, runId: string) {
  if (!isId(runId)) return null;
  const { rows } = await client.query<Row>(
    `SELECT ${RUN_SQL} FROM automation_run r WHERE r.automation_id = $1 AND r.id = $2`,
    [id, runId],
  );
  return rows[0] ? (await named(client, rows))[0]! : null;
}

export type GetWorkflowRunResult =
  { status: "ok"; run: WorkflowRun; failures: RunFailure[] } | WorkflowRefusal;

/** One run with the steps that failed, of many the first. */
export const getWorkflowRun = (
  actor: Actor,
  place: WorkflowPlace,
  id: string,
  runId: string,
): Promise<GetWorkflowRunResult> =>
  reading<GetWorkflowRunResult>(actor, place, id, async (client) => {
    const run = await selectRun(client, id, runId);
    if (!run) return { status: "not_found" };
    const { rows: failures } = await client.query<RunFailure>(
      `SELECT s.step_id AS "stepId", to_json(s.pass) AS pass, s.reason FROM automation_run_step s
        WHERE s.run_id = $1 AND s.status = 'failed' ORDER BY s.n LIMIT ${MAX_FAILURES}`,
      [runId],
    );
    return { status: "ok", run, failures };
  });

export type WorkflowRunStep = {
  /** Counts up in the order in which the steps began, with gaps. */
  number: number;
  stepId: string;
  /** From 1, the last one is that of the innermost repetition. Empty outside of one. */
  pass: number[];
  status: "running" | "done" | "failed" | "canceled";
  outlet: string | null;
  reason: WorkflowReason | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  /** Of a repetition. */
  passCount: number | null;
  /** The objects that it worked with, by setting. */
  uses: ShownData;
  /** What it brought for later steps. */
  data: ShownData;
};
export type StepCursor = { number: number };

type StepRow = Omit<WorkflowRunStep, "uses" | "data"> & {
  uses: Record<string, Reference>;
  data: StepData;
};
export const selectStepRows = async (
  client: PoolClient,
  runId: string,
  { limit, after }: { limit: number; after: StepCursor | null },
): Promise<StepRow[]> =>
  (
    await client.query<StepRow>(
      `SELECT s.n AS number, s.step_id AS "stepId", to_json(s.pass) AS pass, s.status, s.outlet, s.reason,
              ${instant("s.started_at")} AS "startedAt", ${instant("s.finished_at")} AS "finishedAt",
              ${DURATION("s.started_at", "s.finished_at")} AS "durationMs", s.item_count AS "passCount", s.uses, s.data
         FROM automation_run_step s WHERE s.run_id = $1 AND s.n > $2 ORDER BY s.n LIMIT $3`,
      [runId, after?.number ?? 0, limit],
    )
  ).rows;

export type ListWorkflowRunStepsResult =
  | { status: "ok"; items: WorkflowRunStep[]; next: StepCursor | null }
  | WorkflowRefusal;

/** The way of a run, its first step first. */
export const listWorkflowRunSteps = (
  actor: Actor,
  place: WorkflowPlace,
  id: string,
  runId: string,
  { limit, after }: { limit: number; after: StepCursor | null },
): Promise<ListWorkflowRunStepsResult> =>
  reading<ListWorkflowRunStepsResult>(actor, place, id, async (client) => {
    if (!(await selectRun(client, id, runId))) return { status: "not_found" };
    const rows = await selectStepRows(client, runId, {
      ...{ limit: limit + 1, after },
    });
    const page = rows.slice(0, limit);
    const naming = createNaming();
    for (const { uses, data } of page) {
      naming.want(uses);
      naming.want(data);
    }
    await naming.find(client);
    return {
      status: "ok",
      items: page.map(({ uses, data, ...step }) => ({
        ...step,
        uses: naming.showAll(uses),
        data: naming.showAll(data),
      })),
      next: rows.length > limit ? { number: page.at(-1)!.number } : null,
    };
  });

/** Why a run cannot go on, by app.repeat_automation_run. */
export const REPEAT_REFUSALS = [
  "not_failed",
  "not_repeatable",
  "paused",
  "at_rest",
  "access_lost",
] as const;
export type RepeatRefusal = (typeof REPEAT_REFUSALS)[number];

export type RepeatWorkflowRunResult =
  | { status: "repeated"; run: WorkflowRun }
  | { status: RepeatRefusal }
  | VersionConflict
  | WorkflowRefusal
  | Protected;

/**
 * Lets a failed run go on from what failed. It goes on as it began, with its version, its account and its token, so
 * nobody gives it more rights with that.
 */
export const repeatWorkflowRun = (
  actor: Actor,
  { kind, id: placeId }: WorkflowPlace,
  id: string,
  runId: string,
  version: number,
): Promise<RepeatWorkflowRunResult> =>
  writingWorkflow<RepeatWorkflowRunResult>(actor, async (client) => {
    const refused = await refuseWorkflows(client, kind, placeId, "write");
    if (refused) return refused;
    if (
      !(await selectState(client, placeId, id)) ||
      !(await selectRun(client, id, runId))
    ) {
      return { status: "not_found" };
    }
    const { rows } = await client.query<{
      refused: RepeatRefusal | "not_found" | "changed" | null;
    }>("SELECT app.repeat_automation_run($1, $2) AS refused", [runId, version]);
    const status = rows[0]!.refused;
    const run = (await selectRun(client, id, runId))!;
    if (status === null) return { status: "repeated", run };
    return status === "changed"
      ? { status: "version_conflict", currentVersion: run.version }
      : { status };
  }) as Promise<RepeatWorkflowRunResult>;
