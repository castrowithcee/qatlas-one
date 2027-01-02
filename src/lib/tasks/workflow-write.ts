import type { PoolClient } from "pg";
import { refuseProject } from "@/lib/automations/check";
import { fitTitle } from "@/lib/automations/rules";
import { clientHasProjectPermission } from "@/lib/permissions";
import { NOTHING_FOUND } from "@/lib/workflows/reasons";
import {
  Refused,
  type Settings,
  type StepHandler,
  type StepRun,
} from "@/lib/workflows/handler";
import { addComment } from "./comments";
import { changeTasks } from "./change-many";
import { createSubtask } from "./hierarchy";
import {
  changeTask,
  createTask,
  lockForAgent,
  type CreateTaskResult,
  type TaskChange,
} from "./index";
import {
  moveToSection,
  projectOfSection,
  refuseSection,
  sectionOf,
  tasksOf,
} from "./workflow-places";
import {
  checkTaskValues,
  entriesFor,
  entriesInProject,
  mayAtProjects,
  refusal,
  refuseAgent,
  taskValues,
} from "./workflow-values";

/**
 * The steps of workflows that write tasks: new ones, subtasks, any fields of many tasks at once, and comments. Each goes
 * through the operations that people use. When one task is refused, the step fails and all of it goes back.
 */

const NO_TOKEN = "The token may not change tasks.";

/** Why the acting account may not do that with a task of the project, which is unknown while nobody can tell it. */
export async function refuseTasks(
  client: PoolClient,
  placeId: string | undefined,
  permission: "project.edit" | "project.comment" = "project.edit",
  message = "Only a task that you may edit.",
): Promise<string | null> {
  if (!(await mayAtProjects(client, permission))) return NO_TOKEN;
  return placeId === undefined ||
    (await clientHasProjectPermission(client, placeId, permission))
    ? null
    : message;
}

export async function requireToken(
  { client }: StepRun,
  permission: "project.edit" | "project.comment" = "project.edit",
): Promise<void> {
  if (!(await mayAtProjects(client, permission))) {
    throw new Refused("not_editable");
  }
}

/** The title, the description and the fields of a new task. */
async function newTask(
  run: StepRun,
  { title, description, values }: Settings,
): Promise<TaskChange & { title: string }> {
  const change = await taskValues(run, values);
  await refuseAgent(run.client, change.agent, []);
  return {
    ...change,
    title: fitTitle(await run.text(title)),
    ...(description !== undefined && {
      description: await run.text(description),
    }),
  };
}

const created = (
  made: CreateTaskResult,
  unavailable: "project_unavailable" | "not_editable",
): string => {
  if (made.status === "created") return made.task.id;
  throw made.status === "invalid" || made.status === "incomplete"
    ? refusal(made.status)
    : new Refused(unavailable);
};

const CREATE: StepHandler = {
  knows: (_, { projectId }) => ({ task: { placeId: projectId as string } }),
  async check(of, settings, known) {
    const { client, place } = of;
    const refused = await refuseProject(
      client,
      place.workspaceId,
      settings.projectId,
    );
    if (refused) return refused;
    const projectId = (settings.projectId as string).toLowerCase();
    const values = await checkTaskValues(of, projectId, settings.values, known);
    if ("message" in values) return values;
    const sectionId = sectionOf(settings);
    const noSection = await refuseSection(client, projectId, sectionId);
    return noSection
      ? { message: noSection }
      : {
          ok: {
            ...{ ...settings, projectId, ...(sectionId && { sectionId }) },
            ...(settings.values !== undefined && { values: values.ok }),
          },
        };
  },
  async run(run, settings) {
    await requireToken(run);
    const projectId = settings.projectId as string;
    if (await refuseProject(run.client, run.place.workspaceId, projectId)) {
      throw new Refused("project_unavailable");
    }
    const change = await newTask(run, settings);
    const id = created(
      await createTask(run.actor, projectId, {
        ...change,
        ...(await entriesInProject(run, change, projectId)),
      }),
      "project_unavailable",
    );
    const sectionId = sectionOf(settings);
    if (sectionId) await moveToSection(run, projectId, sectionId, [id]);
    return { data: { task: { type: "task", id } } };
  },
};

/** The project whose lists count for a new task below this one, as insertTask finds it for createSubtask. */
async function selectOrigin(
  client: PoolClient,
  parentId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT tp.project_id AS id FROM task_project tp JOIN place p ON p.id = tp.project_id
      WHERE tp.task_id = $1 AND app.has_project_permission(tp.project_id, 'project.edit')
      ORDER BY p.area_id IS NOT NULL, tp.project_id LIMIT 1`,
    [parentId],
  );
  return rows[0]?.id ?? null;
}

const CREATE_SUBTASK: StepHandler = {
  async check(of, settings, known) {
    const { client } = of;
    const { placeId } = known(settings.parent);
    const refused =
      (await refuseTasks(client, placeId)) ??
      (await refuseSection(client, null, settings.sectionId));
    if (refused) return { message: refused };
    const values = await checkTaskValues(of, placeId, settings.values, known);
    return "message" in values
      ? values
      : {
          ok: {
            ...settings,
            ...(settings.values !== undefined && { values: values.ok }),
          },
        };
  },
  async run(run, settings) {
    await requireToken(run);
    const [parent] = await tasksOf(run, settings.parent);
    const origin = await selectOrigin(run.client, parent!);
    if (origin === null) throw new Refused("not_editable");
    const change = await newTask(run, settings);
    const id = created(
      await createSubtask(run.actor, parent!, {
        ...change,
        ...(await entriesInProject(run, change, origin)),
      }),
      "not_editable",
    );
    const sectionId = sectionOf(settings);
    if (sectionId) {
      const projectId = await projectOfSection(run.client, sectionId);
      await moveToSection(run, projectId, sectionId, [id]);
    }
    return { data: { task: { type: "task", id } } };
  },
};

/** Makes the change in each of the tasks. Returns whether that has changed anything. */
export async function changeAll(
  run: StepRun,
  taskIds: string[],
  change: TaskChange,
): Promise<boolean> {
  const { client, actor } = run;
  const { title, ...rest } = change;
  // Before any task is locked, as changeTask does.
  await lockForAgent(client, actor, change.agent);
  // Finds only those that the acting account may edit, and keeps their versions until the end.
  const { rows } = await client.query<{ id: string; version: number }>(
    "SELECT id, version FROM task WHERE id = ANY ($1::uuid[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE",
    [taskIds],
  );
  if (rows.length < taskIds.length) throw new Refused("not_editable");
  await refuseAgent(client, change.agent, taskIds);
  const entriesOf = await entriesFor(client, change, taskIds);
  if (taskIds.length > 1 && title === undefined) {
    const changed = await changeTasks(actor, taskIds, rest, entriesOf);
    if (changed.status !== "changed") throw refusal(changed.status);
    return changed.isChanged;
  }
  // A new title makes a version of the content, which only changeTask writes.
  let isChanged = false;
  for (const { id, version } of rows) {
    const changed = await changeTask(actor, id, {
      ...{ ...change, ...entriesOf(id), version },
    });
    if (changed.status !== "changed") throw refusal(changed.status);
    isChanged ||= changed.task.version !== version;
  }
  return isChanged;
}

const CHANGE: StepHandler = {
  async check(of, settings, known) {
    const { placeId } = known(settings.tasks);
    const refused = await refuseTasks(of.client, placeId);
    if (refused) return { message: refused };
    const values = await checkTaskValues(of, placeId, settings.values, known);
    return "message" in values
      ? values
      : { ok: { ...settings, values: values.ok } };
  },
  async run(run, settings) {
    await requireToken(run);
    const ids = await tasksOf(run, settings.tasks);
    if (ids.length === 0) return { nothing: NOTHING_FOUND };
    const change = await taskValues(run, settings.values);
    return (await changeAll(run, ids, change)) ? {} : { nothing: "unchanged" };
  },
};

const COMMENT: StepHandler = {
  async check({ client }, settings, known) {
    const refused = await refuseTasks(
      ...([client, known(settings.task).placeId, "project.comment"] as const),
      "Only a task that you may comment on.",
    );
    return refused ? { message: refused } : { ok: settings };
  },
  async run(run, { task, text }) {
    await requireToken(run, "project.comment");
    const [id] = await tasksOf(run, task);
    const added = await addComment(run.actor, id!, await run.text(text));
    if (added.status !== "created") throw refusal(added.status);
    return { data: { comment: { type: "comment", id: added.comment.id } } };
  },
};

export const WRITE_STEPS = {
  "task.create": CREATE,
  "task.create_subtask": CREATE_SUBTASK,
  "task.change": CHANGE,
  "task.comment": COMMENT,
};
