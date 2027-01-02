import type { PoolClient } from "pg";
import type { Actor } from "@/lib/auth/actor";
import { customFieldId, isId } from "@/lib/automations/rules";
import type { BaseComparison, BaseMatch } from "@/lib/bases/rules";
import { STATUS_CATEGORIES } from "@/lib/catalogs/rules";
import { withActingAccount } from "@/lib/db";
import {
  checkFieldFilter,
  VALUE_COLUMN,
  workspaceFieldSort,
  type FieldFilter,
  type FieldScope,
  type Parameter,
} from "@/lib/fields";
import { isCalendarDate, type FieldType } from "@/lib/fields/value";
import { workspaceTasksSql } from "./filter";
import {
  PRIORITIES,
  TASK_CONDITION_FIELDS,
  TASK_CONDITION_SORTS,
  type TaskConditionField,
} from "./rules";
import { DEADLINE_END_SQL } from "./sql";
import { openWorkspace, workspaceOrder } from "./workspace";

/**
 * Finds tasks of one project or of all projects of a workspace by conditions, for steps of workflows. The lists that
 * people see have filters of their own, see filter.ts, which know no comparisons. Both read the same tasks.
 */

export type TaskCondition = {
  /** One of TASK_CONDITION_FIELDS or customFields.<field id>. */
  field: string;
  comparison: BaseComparison;
  /** eq: one of them, ne: none of them, contains: one of them in it, null for the empty value. The others take one. */
  values: unknown[];
};
export type TaskSorting = { field: string; descending?: boolean };
/** Where tasks are looked for. Without a project in all of the workspace that are not archived. */
type Where = { workspaceId: string; projectId: string | null };

const isFixed = (field: string): field is TaskConditionField =>
  (TASK_CONDITION_FIELDS as readonly string[]).includes(field);
const scopeOf = ({ workspaceId, projectId }: Where): FieldScope =>
  projectId === null ? { workspaceId } : { projectId };

const NO_FIELD = "Not a field of the tasks there.";
type Checked<T> =
  { ok: T } | { reason: "no_field" | "invalid"; message: string };
const noField = { reason: "no_field", message: NO_FIELD } as const;

/** A field that somebody added, null when no task there can have it. An archived one still tells tasks apart. */
export async function findTaskField(
  client: PoolClient,
  where: Where,
  field: string,
): Promise<FieldFilter["field"] | null> {
  const id = customFieldId(field);
  const found =
    id && (await checkFieldFilter(client, scopeOf(where), { [id]: [] }));
  return found && found.status === "ok" ? found.filters[0]!.field : null;
}

const isDated = (field: string) => field === "planned" || field === "deadline";
const ONE_ONLY: readonly BaseComparison[] = ["lt", "lte", "gt", "gte"];

/** The value in its normal form, undefined when the field has none like that. */
function fixedValue(field: TaskConditionField, raw: unknown): unknown {
  if (raw === null) return null;
  const oneOf = (all: readonly string[]) => all.find((one) => one === raw);
  switch (field) {
    case "title":
      return typeof raw === "string" &&
        !raw.includes("\0") &&
        raw.isWellFormed()
        ? raw
        : undefined;
    case "statusCategory":
      return oneOf(STATUS_CATEGORIES);
    case "priority":
      return oneOf(PRIORITIES);
    case "milestone":
      return typeof raw === "boolean" ? raw : undefined;
    case "planned":
    case "deadline": {
      if (typeof raw !== "string") return undefined;
      if (isCalendarDate(raw)) return raw;
      const time = /^\d{4}-\d{2}-\d{2}T/.test(raw) ? new Date(raw) : null;
      return time && !Number.isNaN(time.getTime())
        ? time.toISOString()
        : undefined;
    }
    default:
      return isId(raw) ? raw.toLowerCase() : undefined;
  }
}

/** A condition on a field that the tasks there have, in its normal form. */
export async function checkTaskCondition(
  client: PoolClient,
  where: Where,
  { field, comparison, values: raw }: TaskCondition,
): Promise<Checked<Typed>> {
  const invalid = (message: string) => ({
    ...{ reason: "invalid" as const, message },
  });
  const type = isFixed(field)
    ? null
    : ((await findTaskField(client, where, field))?.type ?? null);
  if (!isFixed(field) && type === null) return noField;
  const takes =
    comparison === "eq" ||
    comparison === "ne" ||
    (comparison === "contains"
      ? field === "title" || type === "text"
      : isDated(field) || type === "number" || type === "date");
  if (!takes) return invalid(`This field has no '${comparison}'.`);
  if (
    (raw.includes(null) && comparison !== "eq" && comparison !== "ne") ||
    (ONE_ONLY.includes(comparison) && raw.length > 1)
  ) {
    return invalid(`'${comparison}' takes one value that is not empty.`);
  }
  if (isFixed(field)) {
    const values = raw.map((value) => fixedValue(field, value));
    return values.includes(undefined)
      ? invalid(`Not a value for ${field}.`)
      : { ok: { field, comparison, values, type } };
  }
  const id = customFieldId(field)!;
  const checked = await checkFieldFilter(client, scopeOf(where), { [id]: raw });
  return checked.status === "invalid"
    ? invalid(checked.message)
    : {
        ok: {
          ...{ field: `customFields.${id}`, comparison, type },
          values: checked.filters[0]!.values,
        },
      };
}

/** All statuses or types of the workspace that stand for one of these in the list of that one. */
async function selectAlike(
  client: PoolClient,
  workspaceId: string,
  field: "status" | "type",
  wanted: unknown[],
): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT DISTINCT x.id FROM task_${field} w JOIN task_${field} x ON x.workspace_id = w.workspace_id
      WHERE w.id = ANY ($1::uuid[]) AND w.workspace_id = $2 AND app.${field}_in_list(x.id, w.list_id) = w.id`,
    [wanted, workspaceId],
  );
  return rows.map(({ id }) => id);
}

const SQL_COMPARISON = { lt: "<", lte: "<=", gt: ">", gte: ">=" } as const;
/** Of the column of each, of several options that of one. */
export const VALUE_TYPE: Record<FieldType, string> = {
  text: "text",
  number: "double precision",
  date: "date",
  checkbox: "boolean",
  single_select: "uuid",
  multi_select: "uuid",
  person: "uuid",
};

/** Whether the column compares with one of the values, which are not empty. */
function comparedSql(
  column: string,
  type: string,
  comparison: BaseComparison,
  values: unknown[],
  parameter: Parameter,
): string {
  const all = `${parameter(values)}::${type}[]`;
  switch (comparison) {
    case "eq":
    case "ne":
      return `${column} = ANY (${all})`;
    case "contains":
      return `EXISTS (SELECT 1 FROM unnest(${all}) p (part) WHERE strpos(lower(${column}), lower(p.part)) > 0)`;
    default:
      return `${column} ${SQL_COMPARISON[comparison]} (${all})[1]`;
  }
}

/** The same for a day or a time. Next to a day a time counts as its day. */
function datedSql(
  name: string,
  comparison: BaseComparison,
  values: string[],
  zone: string,
  parameter: Parameter,
): string {
  const sign =
    comparison in SQL_COMPARISON
      ? SQL_COMPARISON[comparison as keyof typeof SQL_COMPARISON]
      : "=";
  const inZone = (at: string) =>
    `(${at} AT TIME ZONE ${parameter(zone)}::text)::date`;
  return values
    .map((value) => {
      if (isCalendarDate(value)) {
        return `COALESCE(${name}_date, ${inZone(`${name}_at`)}) ${sign} ${parameter(value)}::date`;
      }
      const at = `${parameter(value)}::timestamptz`;
      return `CASE WHEN ${name}_at IS NULL THEN ${name}_date ${sign} ${inZone(at)} ELSE ${name}_at ${sign} ${at} END`;
    })
    .join(" OR ");
}

type Typed = TaskCondition & { type: FieldType | null };
const valuesOf = (field: string, parameter: Parameter) =>
  `SELECT 1 FROM visible_task_value v WHERE v.task_id = t.id AND v.definition_id = ${parameter(customFieldId(field))}::uuid`;

/** Whether the field compares with one of the values, which are not empty. */
async function matchSql(
  client: PoolClient,
  workspaceId: string,
  { field, comparison, values, type }: Typed,
  zone: string,
  parameter: Parameter,
): Promise<string> {
  const compared = (column: string, type: string, given = values) =>
    comparedSql(column, type, comparison, given, parameter);
  if (!isFixed(field)) {
    const column = `v.${VALUE_COLUMN[type!]}`;
    const isMet =
      type === "multi_select"
        ? `${column} && ${parameter(values)}::uuid[]`
        : compared(column, VALUE_TYPE[type!]);
    return `EXISTS (${valuesOf(field, parameter)} AND ${isMet})`;
  }
  switch (field) {
    case "status":
    case "type": {
      const alike = await selectAlike(client, workspaceId, field, values);
      return compared(`t.${field}_id`, "uuid", alike);
    }
    case "title":
      return compared("w.title", "text");
    case "statusCategory":
      return compared("s.category", "text");
    case "priority":
      return compared("t.priority", "task_priority");
    case "milestone":
      return compared("t.milestone", "boolean");
    case "assignee":
    case "agent":
      return compared(`t.${field}_id`, "uuid");
    case "labels":
      return `EXISTS (SELECT 1 FROM visible_task_label l WHERE l.task_id = t.id AND ${compared("l.label_id", "uuid")})`;
    case "planned":
    case "deadline":
      return datedSql(
        ...([DATED[field], comparison, values as string[]] as const),
        ...([zone, parameter] as const),
      );
  }
}
const DATED = { planned: "w.planned", deadline: "t.deadline" } as const;

function emptySql(field: string, parameter: Parameter): string {
  if (!isFixed(field)) return `NOT EXISTS (${valuesOf(field, parameter)})`;
  switch (field) {
    case "type":
    case "assignee":
    case "agent":
      return `t.${field}_id IS NULL`;
    case "labels":
      return "NOT t.has_label";
    case "planned":
    case "deadline":
      return `num_nonnulls(${DATED[field]}_date, ${DATED[field]}_at) = 0`;
    default:
      return "false";
  }
}

/** As app.base_filter_sql has it for entries: what is empty meets "ne", and else only null. */
async function conditionSql(
  client: PoolClient,
  workspaceId: string,
  condition: Typed,
  zone: string,
  parameter: Parameter,
): Promise<string> {
  const { field, comparison } = condition;
  const values = condition.values.filter((value) => value !== null);
  const any: string[] = [];
  if (values.length > 0) {
    any.push(
      await matchSql(
        ...([client, workspaceId, { ...condition, values }] as const),
        ...([zone, parameter] as const),
      ),
    );
  }
  if (values.length < condition.values.length) {
    any.push(emptySql(field, parameter));
  }
  return `(${any.join(" OR ")})${comparison === "ne" ? " IS NOT TRUE" : ""}`;
}

/** Null for a field that no task there can have. At the end whatever has none. */
async function sortSql(
  client: PoolClient,
  where: Where,
  { field }: TaskSorting,
  at: number,
  zone: string,
  parameter: Parameter,
): Promise<{ keys: string[]; join?: string } | null> {
  switch (field) {
    case "title":
      return { keys: ["lower(w.title)"] };
    case "status":
      // Of several lists those of a category stay together.
      return {
        keys: [
          `array_position(ARRAY['${STATUS_CATEGORIES.join("', '")}'], s.category)`,
          "s.position",
        ],
      };
    case "priority":
      return { keys: ["t.priority"] };
    case "planned":
      return {
        keys: [
          `COALESCE(w.planned_at, w.planned_date::timestamp AT TIME ZONE ${parameter(zone)}::text)`,
        ],
      };
    case "deadline":
      return { keys: [DEADLINE_END_SQL] };
  }
  if ((await findTaskField(client, where, field)) === null) return null;
  const sort = await workspaceFieldSort(
    ...([client, where.workspaceId, customFieldId(field)!] as const),
    ...(["t.id", parameter, `field_sort_${at}`] as const),
  );
  return sort && { keys: [sort.key], join: sort.join };
}

/** Whether the tasks there can be sorted by the field. */
export const isTaskSort = async (
  client: PoolClient,
  where: Where,
  field: string,
): Promise<boolean> =>
  (TASK_CONDITION_SORTS as readonly string[]).includes(field) ||
  (await findTaskField(client, where, field)) !== null;

export type FindTasksResult =
  | { status: "ok"; ids: string[]; more: boolean }
  /** The project or the workspace is out of reach. */
  | { status: "not_found" }
  | { status: "no_field" | "invalid" };

/**
 * The tasks that the actor sees and that meet the conditions, in the order of the project, or without one the oldest
 * first. zone: where a day begins for who asks.
 */
export function findTasks(
  actor: Actor,
  where: Where,
  input: {
    match: BaseMatch;
    conditions: TaskCondition[];
    sort: TaskSorting[];
    zone: string;
    limit: number;
  },
): Promise<FindTasksResult> {
  return withActingAccount<FindTasksResult>(actor, async (client) => {
    const { workspaceId, projectId } = where;
    const { zone, limit } = input;
    if (!(await openWorkspace(client, workspaceId))) {
      return { status: "not_found" };
    }
    const values: unknown[] = [];
    const parameter: Parameter = (value) => `$${values.push(value)}`;
    const placed = await workspaceTasksSql(
      ...([client, actor, workspaceId] as const),
      projectId === null ? {} : { project: [projectId] },
      parameter,
    );
    if (placed.status !== "ok") return { status: "invalid" };
    if (projectId !== null && placed.places.length === 0) {
      return { status: "not_found" };
    }
    const conditions: string[] = [];
    for (const condition of input.conditions) {
      const checked = await checkTaskCondition(client, where, condition);
      if (!("ok" in checked)) return { status: checked.reason };
      conditions.push(
        await conditionSql(client, workspaceId, checked.ok, zone, parameter),
      );
    }
    const joins: string[] = [];
    const keys: string[] = [];
    for (const [at, one] of input.sort.entries()) {
      const sort = await sortSql(client, where, one, at, zone, parameter);
      if (!sort) return { status: "no_field" };
      if (sort.join) joins.push(sort.join);
      const direction = one.descending ? "DESC" : "ASC";
      keys.push(...sort.keys.map((key) => `${key} ${direction} NULLS LAST`));
    }
    const last = (await workspaceOrder(
      ...([client, workspaceId, placed] as const),
      ...([projectId === null ? "createdAt" : "position", false] as const),
      parameter,
    ))!;
    if (last.join) joins.push(last.join);
    // Only for what the view of all tasks does not have.
    if (
      [...input.conditions, ...input.sort].some(
        ({ field }) => field === "title" || field === "planned",
      )
    ) {
      joins.unshift("JOIN task w ON w.id = t.id");
    }
    const all = conditions.join(input.match === "any" ? " OR " : " AND ");
    const { rows } = await client.query<{ id: string }>(
      `SELECT t.id ${placed.from(joins.join(" "), last.joinsPlaced)} ${all && `AND (${all})`}
        ORDER BY ${[...keys, last.key, "t.id"].join(", ")} LIMIT ${parameter(limit + 1)}`,
      values,
    );
    return {
      status: "ok",
      ids: rows.slice(0, limit).map(({ id }) => id),
      more: rows.length > limit,
    };
  });
}
