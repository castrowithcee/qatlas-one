import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionActor } from "@/lib/auth/access";
import type { Actor } from "@/lib/auth/actor";
import { SIGN_IN_PATH } from "@/lib/auth/routes";
import { getWorkspaceCatalogs, type WorkspaceCatalogs } from "@/lib/catalogs";
import { getProjectCatalogs } from "@/lib/catalogs/lists";
import { readTogether } from "@/lib/db";
import { getRequiredFields } from "@/lib/fields";
import { getTaskLists, getTaskView, type TaskLists } from "@/lib/tasks";
import { readProjectHead, readTaskFields } from "../project";
import type { ManagedList } from "../../../kataloge/list-sheet";
import { isTaskId } from "./detail/task-id";
import { defaultPeople } from "./list-data";
import { entriesOfList } from "./task-lists";
import {
  agentEntry,
  controlsOf,
  quickAddOf,
  valuesOf,
  withDuties,
} from "./values";

/** Whoever sends an action; without a session it ends at the sign in. */
export async function sessionActor(): Promise<Actor> {
  const current = await getSessionActor(await headers());
  if (!current) redirect(SIGN_IN_PATH);
  return current;
}

/**
 * Everything the pages and actions of one task need, or of a new one (taskId null). Null when the
 * task is not part of this project or the actor does not see it.
 */
export async function loadTaskForm(
  who: Actor,
  workspaceId: string,
  projectId: string,
  taskId: string | null,
) {
  if (taskId !== null && !isTaskId(taskId)) return null;
  const actor = readTogether(who);
  const project = await readProjectHead(actor, projectId);
  if (!project || project.workspaceId !== workspaceId) return null;
  // A new task gets the lists of the project, one that exists keeps its own.
  const [view, data, own, taskLists, required] = await Promise.all([
    getTaskView(actor, projectId, taskId),
    getWorkspaceCatalogs(actor, workspaceId),
    taskId === null ? getProjectCatalogs(actor, projectId) : null,
    taskId === null ? null : getTaskLists(actor, taskId),
    taskId === null ? [] : getRequiredFields(actor, taskId),
    // Those of the other projects follow, once it is clear which these are.
    readTaskFields(actor, projectId),
  ]);
  if (!view || !data) return null;
  if (!view.task && !own) return null;
  const fields = (await taskFields(actor, projectId, view.task)).filter(
    ({ fieldId }) => !view.hiddenFields.includes(fieldId),
  );
  // What only its other projects require has to be filled in as well before the task is done.
  const further = view.task
    ? required
        .filter(({ id }) => !fields.some(({ fieldId }) => fieldId === id))
        .map(({ id, name, type, options }) => ({
          fieldId: id,
          name,
          type,
          options: options ?? [],
          archived: false,
          required: true,
          defaultValue: null,
        }))
    : [];
  const source = {
    task: view.task && { ...view.task, typeList: taskLists?.type.id },
    statuses: data.catalogs.statuses,
    types: data.catalogs["task-types"],
    lists: own
      ? { status: own.statuses.listId, type: own.taskTypes.listId }
      : undefined,
    labels: data.catalogs.labels,
    people: view.task
      ? view.people
      : await defaultPeople(actor, projectId, fields),
    peopleAt:
      taskId === null ? { placeIds: [projectId] } : { projectId, taskId },
    agents: view.agents.map(agentEntry),
    fields: [...fields, ...further],
  };
  const controls = withDuties(
    controlsOf(source),
    required,
    view.task?.missingFields ?? [],
  );
  return {
    project,
    ...view,
    controls,
    values: valuesOf(source, controls),
    quickAdd: quickAddOf(source),
    statuses: source.statuses,
    lists: taskLists ? managedLists(taskLists, data) : {},
  };
}

/** The lists of the task that the actor may change, by the name of the control. */
function managedLists(
  { manages: project, ...lists }: TaskLists,
  { catalogs, denied }: WorkspaceCatalogs,
): Partial<Record<"status" | "type", ManagedList>> {
  const found: ReturnType<typeof managedLists> = {};
  for (const [name, catalog] of [
    ["status", "statuses"],
    ["type", "task-types"],
  ] as const) {
    const { id, isOwn } = lists[name];
    const all = !isOwn && denied === null;
    if (!all && !project) continue;
    const entries = entriesOfList(catalogs[catalog], id);
    found[name] = { catalog, id, isOwn, all, project, entries };
  }
  return found;
}

/**
 * The fields of this project, then those that only other projects of the task use, as far as the
 * actor sees them: values of all of them can be written here.
 */
async function taskFields(
  actor: Actor,
  projectId: string,
  task: { projects: { id: string }[] } | null,
) {
  const ids = [
    projectId,
    ...(task?.projects ?? [])
      .map(({ id }) => id)
      .filter((id) => id !== projectId),
  ];
  const all = (
    await Promise.all(ids.map((id) => readTaskFields(actor, id)))
  ).flat();
  return all
    .filter(
      (field, at) =>
        all.findIndex(({ fieldId }) => fieldId === field.fieldId) === at,
    )
    .map((field) => ({
      ...field,
      alwaysShown: all.some(
        (other) => other.fieldId === field.fieldId && other.alwaysShown,
      ),
    }));
}
