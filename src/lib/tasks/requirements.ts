import type { PoolClient } from "pg";
import {
  describeRequired,
  unmetRequirements,
  type FieldValues,
  type RequiredField,
  type Requirement,
} from "@/lib/fields";
import type { Task } from "./index";

/**
 * What a task still lacks to get done. Computed when it is read, so it follows every change of a
 * value, a requirement and the projects of the task at once.
 */
export type TaskRequirements = {
  /** Whether a required field is empty, whatever the status is. */
  incomplete: boolean;
  missingFields: RequiredField[];
};

/**
 * Places for what describeMissing fills in. The database looks up the requirements of many tasks at once about as fast
 * as those of one.
 */
export const REQUIREMENT_SQL: Record<keyof TaskRequirements, string> = {
  incomplete: "NULL::boolean",
  missingFields: "NULL::json",
};

/** Completes tasks that were just read with REQUIREMENT_SQL, where it was asked for. */
export async function describeMissing(
  client: PoolClient,
  tasks: { id: string; task: Partial<Task> }[],
): Promise<void> {
  const asked = tasks.filter(
    ({ task }) => "incomplete" in task || "missingFields" in task,
  );
  if (asked.length === 0) return;
  const { rows } = await client.query<Requirement & { taskId: string }>(
    `SELECT task_id AS "taskId", field_id AS "fieldId", project_id AS "projectId"
       FROM app.required_task_fields($1::uuid[]) WHERE missing`,
    [asked.map(({ id }) => id)],
  );
  const missing = new Map<string, Requirement[]>();
  for (const { taskId, ...requirement } of rows) {
    const of = missing.get(taskId);
    if (of) of.push(requirement);
    else missing.set(taskId, [requirement]);
  }
  for (const { id, task } of asked) {
    if ("incomplete" in task) task.incomplete = missing.has(id);
    if ("missingFields" in task) task.missingFields = [];
  }
  const open = asked.filter(
    ({ id, task }) => task.missingFields && missing.has(id),
  );
  const described = await describeRequired(
    client,
    open.map(({ id }) => id),
    open.map(({ id }) => missing.get(id)!),
  );
  open.forEach(({ task }, index) => {
    task.missingFields = described[index];
  });
}

export type IncompleteTask = { status: "incomplete"; missing: RequiredField[] };

/** Why a task with these values may not take the status, which it does not have yet. */
export async function refuseDone(
  client: PoolClient,
  statusId: string,
  of: Parameters<typeof unmetRequirements>[1],
  values: FieldValues,
): Promise<IncompleteTask | null> {
  const status = await client.query<{ done: boolean }>(
    "SELECT category = 'done' AS done FROM task_status WHERE id = $1",
    [statusId],
  );
  if (!status.rows[0]!.done) return null;
  const missing = await unmetRequirements(client, of, values);
  return missing.length > 0 ? { status: "incomplete", missing } : null;
}
