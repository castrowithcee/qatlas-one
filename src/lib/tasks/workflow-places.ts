import type { PoolClient } from "pg";
import { refuseProject } from "@/lib/automations/check";
import { clientHasProjectPermission } from "@/lib/permissions";
import { NOTHING_FOUND } from "@/lib/workflows/reasons";
import {
  Refused,
  type Settings,
  type StepFailure,
  type StepHandler,
  type StepRun,
} from "@/lib/workflows/handler";
import { moveTasks } from "./change-many";
import { lockHierarchy } from "./hierarchy";
import { addTaskToProject, moveTaskToProject } from "./projects";
import { lockOrder } from "./sections";
import { mayAtProjects } from "./workflow-values";

/**
 * The steps of workflows that change where tasks are: their section, and the projects that they belong to. They go by the
 * rules for people: whatever is below a task comes along into a project, and one is moved only with its required fields.
 */

/** The tasks of the setting, one or a list, each once. Fails when one of them is gone or out of reach. */
export async function tasksOf(run: StepRun, raw: unknown): Promise<string[]> {
  const ids = [...new Set((await run.objects(raw)).map(({ id }) => id))];
  if (ids.length === 0) return ids;
  const { rowCount } = await run.client.query(
    "SELECT 1 FROM task WHERE id = ANY ($1::uuid[]) AND deleted_at IS NULL",
    [ids],
  );
  if (rowCount !== ids.length) throw new Refused("task_unavailable");
  return ids;
}

export async function refuseSection(
  client: PoolClient,
  projectId: string | null,
  sectionId: unknown,
): Promise<string | null> {
  if (typeof sectionId !== "string") return null;
  const { rowCount } = await client.query(
    "SELECT 1 FROM project_section WHERE id = $1 AND project_id = COALESCE($2, project_id)",
    [sectionId, projectId],
  );
  return rowCount === 1 ? null : "Not a section of the project.";
}

/** The project of a section. */
export async function projectOfSection(
  client: PoolClient,
  sectionId: string,
): Promise<string> {
  const { rows } = await client.query<{ projectId: string }>(
    `SELECT project_id AS "projectId" FROM project_section WHERE id = $1`,
    [sectionId],
  );
  if (!rows[0]) throw new Refused("section_unavailable");
  return rows[0].projectId;
}

/** Puts the tasks at the end of the section in their order, null for none. Returns whether one of them was elsewhere. */
export async function moveToSection(
  { client, actor }: StepRun,
  projectId: string,
  sectionId: string | null,
  taskIds: string[],
): Promise<boolean> {
  if (!(await clientHasProjectPermission(client, projectId, "project.view"))) {
    throw new Refused("project_unavailable");
  }
  if (!(await clientHasProjectPermission(client, projectId, "project.edit"))) {
    throw new Refused("not_editable");
  }
  const moved = await moveTasks(actor, projectId, sectionId, taskIds);
  switch (moved.status) {
    case "moved":
      return moved.isMoved;
    case "no_section":
      throw new Refused("section_unavailable");
    case "not_in_project":
      throw new Refused("not_in_project");
  }
}

const idOf = (settings: Settings, name: string): string =>
  (settings[name] as string).toLowerCase();
export const sectionOf = ({ sectionId }: Settings): string | null =>
  typeof sectionId === "string" ? sectionId.toLowerCase() : null;

/** What the setting names is a project of the workspace whose tasks the acting account may share with others. */
async function refuseSharing(
  client: PoolClient,
  workspaceId: string,
  projectId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ may: boolean }>(
    "SELECT app.may_share_tasks_of(id) AS may FROM project WHERE id = $1 AND workspace_id = $2",
    [projectId, workspaceId],
  );
  return !rows[0]
    ? "Not a project of this workspace that you see."
    : rows[0].may
      ? null
      : "Only a project whose tasks you may add to others and take out.";
}
const isArchived = async (client: PoolClient, projectId: string) =>
  (
    await client.query(
      "SELECT 1 FROM project WHERE id = $1 AND archived_at IS NOT NULL",
      [projectId],
    )
  ).rowCount === 1;
const ARCHIVED = "The project is archived.";

/** What adding and moving tell alike. What is not foreseen is tried again. */
const SHARING: Partial<Record<string, StepFailure>> = {
  not_found: "task_unavailable",
  project_not_found: "project_unavailable",
  other_workspace: "project_unavailable",
  archived: "project_unavailable",
  forbidden: "not_editable",
  subtasks_forbidden: "not_editable",
  too_many_subtasks: "too_many_subtasks",
  incomplete: "missing_fields",
  not_in_source: "not_in_project",
};
const sharingRefusal = (status: string): Error => {
  const reason = SHARING[status];
  return reason ? new Refused(reason) : new Error(`Unexpected: ${status}`);
};

/** As it is now: what was moved before can have taken it along. */
async function selectStanding(
  client: PoolClient,
  taskId: string,
  projectIds: string[],
): Promise<{ version: number; projects: string[] }> {
  const { rows } = await client.query<{ version: number; projects: string[] }>(
    `SELECT t.version, ARRAY(SELECT tp.project_id FROM task_project tp
                              WHERE tp.task_id = t.id AND tp.project_id = ANY ($2::uuid[])) AS projects
       FROM task t WHERE t.id = $1 AND t.deleted_at IS NULL`,
    [taskId, projectIds],
  );
  if (!rows[0]) throw new Refused("task_unavailable");
  return rows[0];
}

const TO_SECTION: StepHandler = {
  async check({ client, place: { workspaceId } }, settings) {
    const projectId = idOf(settings, "projectId");
    if (await refuseProject(client, workspaceId, projectId)) {
      return { message: "Only a project of this workspace that you may edit." };
    }
    const sectionId = sectionOf(settings);
    const refused = await refuseSection(client, projectId, sectionId);
    return refused
      ? { message: refused }
      : {
          ok: { ...settings, projectId, ...(sectionId && { sectionId }) },
        };
  },
  async run(run, settings) {
    if (!(await mayAtProjects(run.client, "project.edit"))) {
      throw new Refused("not_editable");
    }
    const projectId = idOf(settings, "projectId");
    const ids = await tasksOf(run, settings.tasks);
    if (ids.length === 0) return { nothing: NOTHING_FOUND };
    const sectionId = sectionOf(settings);
    return (await moveToSection(run, projectId, sectionId, ids))
      ? {}
      : { nothing: "unchanged" };
  },
};

/** What a step does with one task. Returns whether that has changed anything. */
type Share = (
  run: StepRun,
  taskId: string,
  settings: Settings,
) => Promise<boolean>;
const sharing = (isMove: boolean, share: Share): StepHandler => ({
  async check({ client, place: { workspaceId } }, settings, known) {
    const projectId = idOf(settings, "projectId");
    const from = isMove ? idOf(settings, "fromProjectId") : null;
    if (from === projectId) return { message: "It is the same project." };
    const { placeId } = known(settings.tasks);
    for (const id of [projectId, from ?? placeId]) {
      const refused =
        id && (await refuseSharing(client, workspaceId, id.toLowerCase()));
      if (refused) return { message: refused };
    }
    if (await isArchived(client, projectId)) return { message: ARCHIVED };
    const sectionId = sectionOf(settings);
    const refused = await refuseSection(client, projectId, sectionId);
    return refused
      ? { message: refused }
      : {
          ok: {
            ...{ ...settings, projectId, ...(from && { fromProjectId: from }) },
            ...(sectionId && { sectionId }),
          },
        };
  },
  async run(run, settings) {
    if (!(await mayAtProjects(run.client, "project.edit"))) {
      throw new Refused("not_editable");
    }
    const ids = await tasksOf(run, settings.tasks);
    if (ids.length === 0) return { nothing: NOTHING_FOUND };
    const sectionId = sectionOf(settings);
    const projectId = idOf(settings, "projectId");
    if (sectionId) {
      // Both before any task, as everybody who moves tasks takes them.
      await lockHierarchy(run.client, run.place.workspaceId);
      await lockOrder(run.client, projectId);
    }
    let isChanged = false;
    for (const id of ids) {
      if (await share(run, id, settings)) isChanged = true;
    }
    if (sectionId && (await moveToSection(run, projectId, sectionId, ids))) {
      isChanged = true;
    }
    return isChanged ? {} : { nothing: "unchanged" };
  },
});

const ADD = sharing(false, async ({ client, actor }, taskId, settings) => {
  const projectId = idOf(settings, "projectId");
  const { version, projects } = await selectStanding(client, taskId, [
    projectId,
  ]);
  const added = await addTaskToProject(actor, taskId, projectId, version);
  if (added.status !== "ok") throw sharingRefusal(added.status);
  return projects.length === 0 || added.subtree.affected.length > 0;
});

const MOVE = sharing(true, async ({ client, actor }, taskId, settings) => {
  const to = idOf(settings, "projectId");
  const from = idOf(settings, "fromProjectId");
  const { version, projects } = await selectStanding(client, taskId, [
    ...[from, to],
  ]);
  // It came along with one above it, or somebody has moved it already.
  if (!projects.includes(from) && projects.includes(to)) return false;
  const moved = await moveTaskToProject(actor, taskId, { from, to, version });
  if (moved.status !== "moved") throw sharingRefusal(moved.status);
  return true;
});

export const PLACE_STEPS = {
  "task.move_to_section": TO_SECTION,
  "task.add_to_project": ADD,
  "task.move_to_project": MOVE,
};
