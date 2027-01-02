import type { PoolClient } from "pg";
import type { Actor } from "@/lib/auth/actor";
import { withActingAccount } from "@/lib/db";
import {
  checkFieldValues,
  VALUE_COLUMN,
  type CheckedFieldValues,
  type FieldValues,
} from "@/lib/fields";
import { resolveAgent } from "./agent";
import { confirmDates } from "./automated-dates";
import { VALUE_TYPE } from "./find";
import { historyOf, recordHistories } from "./history";
import {
  assignments,
  checkContent,
  checkReferences,
  lockForAgent,
  selectTasks,
  type InvalidTask,
  type Task,
  type TaskChange,
  type TaskField,
} from "./index";
import { recordTasks, recordTasksIn } from "./record";
import { lockOrder, sectionEntry } from "./sections";
import { expectAll } from "./subtree";

/**
 * The same change of many tasks with few statements, for a step of a workflow. It asks what changeTask asks, and all of
 * them are changed or none.
 */

const FIELDS = [
  ...(["id", "version", "status", "statusCategory", "type"] as const),
  ...(["priority", "milestone", "labels", "assignee", "agent"] as const),
  ...(["planned", "deadline", "customFields"] as const),
] as const satisfies readonly TaskField[];
type Known = Pick<Task, (typeof FIELDS)[number]>;

/** Without what writes a version of the content of each task. */
export type SharedChange = Omit<TaskChange, "title" | "description">;
/** The status and the type can differ, as each task has them from its own lists. */
export type OwnEntries = Pick<TaskChange, "status" | "type">;

export type ChangeTasksResult =
  | { status: "changed"; isChanged: boolean }
  /** One of them cannot be edited, or is gone. */
  | { status: "forbidden" }
  | InvalidTask
  | { status: "incomplete" };

type Planned = {
  id: string;
  set: ReturnType<typeof assignments>;
  added: string[];
  removed: string[];
  fields: CheckedFieldValues;
};

/** Asks once for everything that the answer depends on. */
function createMemory() {
  const known = new Map<string, unknown>();
  return async <T>(of: unknown[], ask: () => Promise<T>): Promise<T> => {
    const key = JSON.stringify(of);
    if (!known.has(key)) known.set(key, await ask());
    return known.get(key) as T;
  };
}

const grouped = <T>(all: T[], by: (one: T) => unknown): T[][] => [
  ...Map.groupBy(all, (one) => JSON.stringify(by(one))).values(),
];
const lower = (id: string | null | undefined) => id?.toLowerCase() ?? id;

export function changeTasks(
  actor: Actor,
  taskIds: string[],
  change: SharedChange,
  entriesOf: (taskId: string) => OwnEntries,
): Promise<ChangeTasksResult> {
  return withActingAccount<ChangeTasksResult>(actor, async (client) => {
    const content = checkContent(change);
    if ("status" in content) return content;
    await lockForAgent(client, actor, change.agent);
    // Finds only those that the actor may edit, and keeps them as they are until the end.
    const { rows: about } = await client.query<{
      id: string;
      workspaceId: string;
    }>(
      `SELECT id, workspace_id AS "workspaceId" FROM task WHERE id = ANY ($1::uuid[]) AND deleted_at IS NULL
        ORDER BY id FOR UPDATE`,
      [taskIds],
    );
    const workspaceId = about[0]?.workspaceId;
    if (
      workspaceId === undefined ||
      about.length < taskIds.length ||
      about.some((task) => task.workspaceId !== workspaceId)
    ) {
      return { status: "forbidden" };
    }
    const read = async () =>
      new Map(
        ((await selectTasks(client, taskIds, FIELDS)) as Known[]).map(
          (task) => [task.id, task],
        ),
      );
    const before = await read();
    const places = await selectPlaces(client, taskIds);
    const done = await selectRequired(client, taskIds, entriesOf);
    const once = createMemory();
    const labels = change.labels && [
      ...new Set(change.labels.map((id) => id.toLowerCase())),
    ];

    const all: Planned[] = [];
    for (const id of taskIds) {
      const task = before.get(id)!;
      const { projects, lists } = places.get(id)!;
      const own = entriesOf(id);
      const now = {
        status: own.status?.toLowerCase(),
        type: lower(own.type),
        assignee: lower(change.assignee),
      };
      const added = labels?.filter((it) => !task.labels.includes(it)) ?? [];
      // What stays was chosen before, and may no longer be one to choose.
      const chosen = {
        status: now.status === task.status ? undefined : now.status,
        type: now.type === task.type ? undefined : now.type,
        assignee: now.assignee === task.assignee ? undefined : now.assignee,
        labels: added,
      };
      const refused = await once([projects, lists, chosen], () =>
        checkReferences(client, workspaceId, projects, { taskId: id }, chosen),
      );
      if (refused) return refused;
      const { agent: wanted } = change;
      const former = task.agent?.id ?? null;
      const agent =
        wanted === undefined
          ? undefined
          : await once(["agent", projects, former], () =>
              resolveAgent(client, wanted, former, projects),
            );
      if (agent?.status === "invalid") return agent;
      const fields = await checkValues(client, once, {
        ...{ workspaceId, projects, task, values: change.customFields },
      });
      if (fields.status === "invalid") return fields;
      if (
        chosen.status !== undefined &&
        task.statusCategory !== "done" &&
        done.statuses.has(chosen.status)
      ) {
        const values: FieldValues = { ...task.customFields };
        for (const { field, value } of fields.changes) values[field.id] = value;
        const required = done.required.get(id) ?? [];
        if (required.some((field) => (values[field] ?? null) === null)) {
          return { status: "incomplete" };
        }
      }
      all.push({
        ...{ id, added, fields: fields.changes },
        set: assignments({ ...content, ...now, agent: agent?.id }),
        removed: labels ? task.labels.filter((it) => !labels.includes(it)) : [],
      });
    }

    await write(client, workspaceId, all);
    const after = await read();
    for (const id of taskIds) {
      await confirmDates(
        ...([client, id, content, before.get(id)!, after.get(id)!] as const),
      );
    }
    const untold = { title: "", description: "" };
    await recordHistories(
      client,
      workspaceId,
      taskIds.flatMap((taskId) =>
        historyOf(
          { ...before.get(taskId)!, ...untold },
          { ...after.get(taskId)!, ...untold },
        ).map((entry) => ({ ...entry, taskId })),
      ),
    );
    const changed = taskIds.filter(
      (id) => before.get(id)!.version !== after.get(id)!.version,
    );
    await recordTasks(client, changed);
    return { status: "changed", isChanged: changed.length > 0 };
  });
}

/** The projects that count for each task, as the actor sees them, and the lists that apply to it. */
async function selectPlaces(
  client: PoolClient,
  taskIds: string[],
): Promise<Map<string, { projects: string[]; lists: string[] }>> {
  const { rows } = await client.query<{
    id: string;
    projects: string[];
    lists: string[];
  }>(
    `SELECT l.task_id AS id, ARRAY[l.status_list_id, l.type_list_id] AS lists,
            ARRAY(SELECT tp.project_id FROM task_project tp
                   WHERE tp.task_id = l.task_id AND tp.grants ORDER BY tp.project_id) AS projects
       FROM app.task_lists($1::uuid[]) l`,
    [taskIds],
  );
  return new Map(rows.map(({ id, ...at }) => [id, at]));
}

/** Which of the new statuses say that a task is done, and what each task then needs. */
async function selectRequired(
  client: PoolClient,
  taskIds: string[],
  entriesOf: (taskId: string) => OwnEntries,
): Promise<{ statuses: Set<string>; required: Map<string, string[]> }> {
  const wanted = new Set(taskIds.flatMap((id) => entriesOf(id).status ?? []));
  const found =
    wanted.size > 0
      ? await client.query<{ id: string }>(
          "SELECT id FROM task_status WHERE id = ANY ($1::uuid[]) AND category = 'done'",
          [[...wanted]],
        )
      : { rows: [] };
  const statuses = new Set(found.rows.map(({ id }) => id));
  if (statuses.size === 0) return { statuses, required: new Map() };
  const { rows } = await client.query<{ id: string; fields: string[] }>(
    `SELECT r.task_id AS id, array_agg(r.field_id) AS fields
       FROM app.required_task_fields($1::uuid[]) r GROUP BY r.task_id`,
    [taskIds],
  );
  return {
    statuses,
    required: new Map(rows.map(({ id, fields }) => [id, fields])),
  };
}

async function checkValues(
  client: PoolClient,
  once: ReturnType<typeof createMemory>,
  {
    workspaceId,
    projects,
    task,
    values,
  }: {
    workspaceId: string;
    projects: string[];
    task: Known;
    values: TaskChange["customFields"];
  },
) {
  const input = {
    ...{ workspaceId, projectIds: projects, target: "task" as const, values },
    current: task.customFields,
  };
  const named = Object.keys(values ?? {}).map(
    (id) => task.customFields[id.toLowerCase()] ?? null,
  );
  const checked = await once(["fields", projects, named], () =>
    checkFieldValues(client, input),
  );
  // A project that the actor does not see can require a field of this task alone.
  return checked.status === "ok"
    ? checked
    : checkFieldValues(client, { ...input, taskId: task.id });
}

async function write(
  client: PoolClient,
  workspaceId: string,
  all: Planned[],
): Promise<void> {
  const pairs = (of: "added" | "removed") => {
    const some = all.flatMap(({ id, [of]: labels }) =>
      labels.map((label) => [id, label] as const),
    );
    return [some.map(([id]) => id), some.map(([, label]) => label)] as const;
  };
  const [from, removed] = pairs("removed");
  if (removed.length > 0) {
    await client.query(
      `DELETE FROM task_label WHERE (task_id, label_id) IN (
         SELECT u.task, u.label FROM unnest($1::uuid[], $2::uuid[]) AS u (task, label))`,
      [from, removed],
    );
  }
  const [to, added] = pairs("added");
  if (added.length > 0) {
    await client.query(
      `INSERT INTO task_label (task_id, workspace_id, label_id)
       SELECT u.task, $1::uuid, u.label FROM unnest($2::uuid[], $3::uuid[]) AS u (task, label)`,
      [workspaceId, to, added],
    );
  }
  const values = all.flatMap(({ id, fields }) =>
    fields.map((one) => ({ id, ...one })),
  );
  for (const same of grouped(values, ({ field, value }) => [field.id, value])) {
    const { field, value } = same[0]!;
    const ids = same.map(({ id }) => id);
    await client.query(
      "DELETE FROM field_value WHERE task_id = ANY ($1::uuid[]) AND definition_id = $2",
      [ids, field.id],
    );
    if (value === null) continue;
    const type = `${VALUE_TYPE[field.type]}${field.type === "multi_select" ? "[]" : ""}`;
    await client.query(
      `INSERT INTO field_value (workspace_id, task_id, definition_id, type, ${VALUE_COLUMN[field.type]})
       SELECT $1::uuid, u.id, $3::uuid, $4::text, $5::${type} FROM unnest($2::uuid[]) AS u (id)`,
      [workspaceId, ids, field.id, field.type, value],
    );
  }
  // Labels and values are part of a task: a new time makes the triggers count the change.
  const now = new Date();
  const updates = all.map(({ id, set, added, removed, fields }) => ({
    id,
    set:
      added.length + removed.length + fields.length > 0
        ? [...set, ["updated_at", now] as [string, unknown]]
        : set,
  }));
  for (const same of grouped(updates, ({ set }) => set)) {
    const { set } = same[0]!;
    if (set.length === 0) continue;
    const ids = same.map(({ id }) => id);
    expectAll(
      await client.query(
        `UPDATE task SET ${set.map(([column], at) => `${column} = $${at + 2}`).join(", ")} WHERE id = ANY ($1::uuid[])`,
        [ids, ...set.map(([, value]) => value)],
      ),
      ids,
    );
  }
}

export type MoveTasksResult =
  | { status: "moved"; isMoved: boolean }
  /** One of the tasks is not in the project. */
  | { status: "not_in_project" }
  | { status: "no_section" };

/**
 * Puts the tasks at the end of a section of the project in their order, null for none. What is there already stays where
 * it is. The caller has checked project.edit there.
 */
export function moveTasks(
  actor: Actor,
  projectId: string,
  sectionId: string | null,
  taskIds: string[],
): Promise<MoveTasksResult> {
  return withActingAccount<MoveTasksResult>(actor, async (client) => {
    await lockOrder(client, projectId);
    if (sectionId !== null) {
      const { rowCount } = await client.query(
        "SELECT 1 FROM project_section WHERE id = $1 AND project_id = $2",
        [sectionId, projectId],
      );
      if (rowCount !== 1) return { status: "no_section" };
    }
    const { rows } = await client.query<{
      id: string;
      section: string | null;
      workspaceId: string;
    }>(
      `SELECT tp.task_id AS id, tp.section_id AS section, tp.workspace_id AS "workspaceId"
         FROM task_project tp JOIN task t ON t.id = tp.task_id
        WHERE tp.project_id = $1 AND tp.task_id = ANY ($2::uuid[])
        ORDER BY array_position($2::uuid[], tp.task_id)`,
      [projectId, taskIds],
    );
    if (rows.length < taskIds.length) return { status: "not_in_project" };
    const moved = rows.filter(({ section }) => section !== sectionId);
    const ids = moved.map(({ id }) => id);
    if (ids.length === 0) return { status: "moved", isMoved: false };
    expectAll(
      await client.query(
        `UPDATE task_project tp SET section_id = $3, position = n.position
           FROM (SELECT u.id, nextval('app.task_position_seq') AS position
                   FROM (SELECT id FROM unnest($2::uuid[]) WITH ORDINALITY AS o (id, n) ORDER BY n) u) n
          WHERE tp.project_id = $1 AND tp.task_id = n.id`,
        [projectId, ids, sectionId],
      ),
      ids,
    );
    await recordHistories(
      client,
      moved[0]!.workspaceId,
      moved.map(({ id, section }) => ({
        taskId: id,
        ...sectionEntry(projectId, section, sectionId),
      })),
    );
    await recordTasksIn(client, projectId, ids);
    return { status: "moved", isMoved: true };
  });
}
