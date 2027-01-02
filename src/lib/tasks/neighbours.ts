import type { PoolClient } from "pg";
import { DEPENDENT_TASK_SQL, type DependentTask } from "./dependencies";
import type { Task } from "./index";

type Field = "parent" | "subtasks" | "blockedBy" | "blocks";

/** Places for what describeNeighbours fills in. */
export const NEIGHBOUR_SQL: Record<Field, string> = {
  parent: "NULL::json",
  subtasks: "NULL::json",
  blockedBy: "NULL::json",
  blocks: "NULL::json",
};

/** Where the two ends of a relation stand, and what each end is for the other. */
const RELATIONS: {
  table: string;
  ends: [column: string, other: string, field: Field][];
}[] = [
  {
    table: "task_parent",
    ends: [
      ["task_id", "parent_id", "parent"],
      ["parent_id", "task_id", "subtasks"],
    ],
  },
  {
    table: "task_dependency",
    ends: [
      ["task_id", "blocker_id", "blockedBy"],
      ["blocker_id", "task_id", "blocks"],
    ],
  },
];

/**
 * Completes tasks that were just read with NEIGHBOUR_SQL, where it was asked for, with the other tasks that the actor
 * sees. All at once: for each task and field on its own, PostgreSQL works out the policies every time.
 */
export async function describeNeighbours(
  client: PoolClient,
  tasks: { id: string; task: Partial<Task> }[],
): Promise<void> {
  const fields = (Object.keys(NEIGHBOUR_SQL) as Field[]).filter(
    (field) => tasks[0] && field in tasks[0].task,
  );
  if (fields.length === 0) return;
  const relations = RELATIONS.map(({ table, ends }) => ({
    table,
    ends: ends.filter(([, , field]) => fields.includes(field)),
  })).filter(({ ends }) => ends.length > 0);
  const { rows } = await client.query<{
    owner: string;
    field: Field;
    task: DependentTask;
  }>(
    `WITH ${relations
      .map(
        ({ table, ends }) => `${table}_row AS MATERIALIZED (
       SELECT * FROM ${table} WHERE ${ends.map(([column]) => `${column} = ANY ($1::uuid[])`).join(" OR ")})`,
      )
      .join(", ")}
     SELECT n.owner, n.field, ${DEPENDENT_TASK_SQL} AS task
       FROM (${relations
         .flatMap(({ table, ends }) =>
           ends.map(
             ([column, other, field]) =>
               `SELECT ${column} AS owner, '${field}' AS field, ${other} AS id FROM ${table}_row WHERE ${column} = ANY ($1::uuid[])`,
           ),
         )
         .join(" UNION ALL ")}) n
       JOIN task o ON o.id = n.id
       JOIN task_status os ON os.id = o.status_id
      ORDER BY o.created_at, o.id`,
    [tasks.map(({ id }) => id)],
  );
  const found = new Map<string, DependentTask[]>();
  for (const { owner, field, task } of rows) {
    const key = `${owner} ${field}`;
    const of = found.get(key);
    if (of) of.push(task);
    else found.set(key, [task]);
  }
  for (const { id, task } of tasks) {
    for (const field of fields) {
      const of = found.get(`${id} ${field}`) ?? [];
      if (field === "parent") task.parent = of[0] ?? null;
      else task[field] = of;
    }
  }
}
