import type { PoolClient } from "pg";
import {
  checkNewTaskValue,
  NO_FIELD,
  type Checked,
} from "@/lib/automations/check";
import {
  customFieldId,
  fitTitle,
  isDateField,
  isId,
  isSettableField,
  readFieldValue,
  type FailureReason,
} from "@/lib/automations/rules";
import { isCalendarDate, type FieldType } from "@/lib/fields/value";
import { valuesSchema } from "@/lib/workflows/check";
import { readValue } from "@/lib/workflows/data";
import { isPlain } from "@/lib/workflows/directory";
import { asFieldValue } from "@/lib/workflows/found";
import {
  Refused,
  type Checking,
  type Known,
  type StepRun,
} from "@/lib/workflows/handler";
import { resolveAgent } from "./agent";
import { findTaskField } from "./find";
import type { TaskChange } from "./index";
import { getInProjectLists, selectAllInTaskLists } from "./lists";
import { normalizeTitle, type TaskDate } from "./rules";

/** What steps of workflows set the fields of tasks to, when they are published and when they run. */

const REFUSALS: Partial<Record<string, FailureReason>> = {
  not_found: "not_editable",
  forbidden: "not_editable",
  invalid: "value_unavailable",
  incomplete: "missing_fields",
};
/** What is not foreseen counts as an error and is tried again. */
export const refusal = (status: string): Error => {
  const reason = REFUSALS[status];
  return reason ? new Refused(reason) : new Error(`Unexpected: ${status}`);
};

/** False for a token without that right in projects, also for the one that the workflow was published with. */
export async function mayAtProjects(
  client: PoolClient,
  permission: "project.edit" | "project.comment",
): Promise<boolean> {
  const { rows } = await client.query<{ may: boolean }>(
    "SELECT app.may_at_projects($1) AS may",
    [permission],
  );
  return rows[0]!.may;
}

const isDay = (value: unknown) =>
  value === null || (typeof value === "string" && isCalendarDate(value));

/**
 * A field of a task and what it is set to, both in their normal form. placeId: a project that the task is in, undefined
 * while nobody can tell where it will be. Then only the form is checked.
 */
export async function checkTaskValue(
  { client, place }: Checking,
  placeId: string | undefined,
  field: string,
  raw: unknown,
  known: (data: unknown) => Known = () => ({}),
): Promise<Checked<{ field: string; value: unknown }>> {
  const given = readValue(raw);
  if (!given) return { message: "The value is missing." };
  const at = { workspaceId: place.workspaceId, placeId };
  if (customFieldId(field) !== null) {
    const where = { ...at, projectId: placeId ?? null };
    const found = await findTaskField(client, where, field);
    if (!found || found.archived) return { message: NO_FIELD };
  }
  if (!("literal" in given)) {
    const { type } = "data" in given ? known(given.data) : {};
    return type !== undefined && !isPlain(type)
      ? { message: "No field of a task leads to an object." }
      : { ok: { field, value: raw } };
  }
  const { literal } = given;
  const wrong = { message: `Not a value for ${field}.` };
  if (isDateField(field)) {
    return isDay(literal)
      ? { ok: { field, value: literal } }
      : { message: "Only a day as YYYY-MM-DD, or null for none." };
  }
  if (field === "title") {
    const title = typeof literal === "string" ? normalizeTitle(literal) : null;
    return title === null ? wrong : { ok: { field, value: title } };
  }
  if (field === "agent") {
    if (literal !== null && !isId(literal)) return wrong;
    if (placeId === undefined) return { ok: { field, value: literal } };
    const agent = await resolveAgent(client, literal, null, [placeId]);
    return agent.status === "ok"
      ? { ok: { field, value: agent.id } }
      : { message: agent.message };
  }
  if (placeId !== undefined) {
    return checkNewTaskValue(client, { ...at, placeId }, field, literal);
  }
  if (!isSettableField(field)) return { ok: { field, value: literal } };
  const value = readFieldValue(field, literal);
  return value === undefined ? wrong : { ok: { field, value } };
}

/** The same for all that a step sets. */
export async function checkTaskValues(
  of: Checking,
  placeId: string | undefined,
  raw: unknown,
  known: (data: unknown) => Known,
): Promise<Checked<{ field: string; value: unknown }[]>> {
  const values: { field: string; value: unknown }[] = [];
  for (const { field, value } of valuesSchema.parse(raw ?? [])) {
    const checked = await checkTaskValue(of, placeId, field, value, known);
    if ("message" in checked) return checked;
    values.push(checked.ok);
  }
  return { ok: values };
}

/** A day, or a time in the zone that the data comes with. */
function asTaskDate(value: unknown, timeZone: string): TaskDate | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Refused("value_unavailable");
  return isCalendarDate(value) ? { date: value } : { at: value, timeZone };
}

const CUSTOM_TYPE = "SELECT type FROM field_definition WHERE id = $1";

/** What the field is set to, in the form that a change of a task takes. A status or type is still that of the workflow. */
export async function taskValue(
  run: StepRun,
  field: string,
  raw: unknown,
): Promise<TaskChange> {
  const given = await run.value(raw);
  const isFixed = "literal" in given;
  const found = isFixed ? given.literal : given.value;
  const id = customFieldId(field);
  if (id !== null) {
    const { rows } = await run.client.query<{ type: FieldType }>(CUSTOM_TYPE, [
      id,
    ]);
    if (!rows[0]) throw new Refused("field_unavailable");
    const value = isFixed ? found : await asFieldValue(given, rows[0].type);
    return { customFields: { [id]: value } };
  }
  if (isDateField(field)) {
    const zone = (!isFixed && given.zone) || run.accountZone;
    return { [field]: asTaskDate(found, zone) };
  }
  if (field === "title") {
    return { title: fitTitle(isFixed ? String(found) : await given.text()) };
  }
  // One of a list of one is that one.
  const [only, ...more] = [found].flat();
  const single = more.length > 0 ? found : (only ?? null);
  if (field === "agent") {
    const agent = (!isFixed && given.key) || single;
    if (agent !== null && !isId(agent)) throw new Refused("value_unavailable");
    return { agent };
  }
  const value = isSettableField(field)
    ? readFieldValue(field, field === "labels" ? [found ?? []].flat() : single)
    : undefined;
  if (value === undefined) throw new Refused("value_unavailable");
  return { [field]: value };
}

export async function taskValues(
  run: StepRun,
  raw: unknown,
): Promise<TaskChange> {
  const change: TaskChange = {};
  for (const { field, value } of valuesSchema.parse(raw ?? [])) {
    const { customFields, ...fixed } = await taskValue(run, field, value);
    Object.assign(change, fixed);
    if (customFields) {
      change.customFields = { ...change.customFields, ...customFields };
    }
  }
  return change;
}

type Entries = Pick<TaskChange, "status" | "type">;
/** The status and type that stand for those of the change in other lists. */
function entriesAs(
  { status, type }: TaskChange,
  there: { status: string | null; type: string | null } | undefined,
): Entries {
  if ((status && !there?.status) || (type && !there?.type)) {
    throw new Refused("value_unavailable");
  }
  return {
    ...(status && { status: there!.status! }),
    ...(type !== undefined && { type: type && there!.type }),
  };
}

/** For each of the tasks: the workflow names entries of the lists of a project, and a task may have others. */
export async function entriesFor(
  client: PoolClient,
  change: TaskChange,
  taskIds: string[],
): Promise<(taskId: string) => Entries> {
  const { status = null, type = null } = change;
  const entries =
    status === null && type === null
      ? null
      : await selectAllInTaskLists(
          client,
          taskIds.map((taskId) => ({ taskId, status, type })),
        );
  return (taskId) => entriesAs(change, entries?.get(taskId));
}

/** The same for a new task of the project. */
export async function entriesInProject(
  { actor }: StepRun,
  change: TaskChange,
  projectId: string,
): Promise<Entries> {
  const { status, type } = change;
  return entriesAs(
    change,
    await getInProjectLists(actor, projectId, {
      ...(status && { status }),
      ...(type && { type }),
    }),
  );
}

/**
 * The workflow enters and replaces no agent that the token could not which it was published with: a token does that with
 * its own one alone.
 */
export async function refuseAgent(
  client: PoolClient,
  agent: string | null | undefined,
  taskIds: string[],
): Promise<void> {
  if (agent === undefined) return;
  const { rows } = await client.query<{ foreign: boolean; held: boolean }>(
    `SELECT $1::uuid IS DISTINCT FROM k.own AND $1::uuid IS NOT NULL AS foreign,
            EXISTS (SELECT 1 FROM task t WHERE t.id = ANY ($2::uuid[]) AND t.agent_id IS DISTINCT FROM k.own
                       AND t.agent_id IS DISTINCT FROM $1::uuid AND t.agent_id IS NOT NULL) AS held
       FROM (SELECT x.token, (SELECT a.agent_id FROM api_token a WHERE a.id = x.token) AS own
               FROM (SELECT NULLIF(current_setting('app.acting_scope', true), '')::uuid) x (token)) k
      WHERE k.token IS NOT NULL`,
    [agent, taskIds],
  );
  if (rows[0]?.foreign) throw new Refused("value_unavailable");
  if (rows[0]?.held) throw new Refused("not_editable");
}
