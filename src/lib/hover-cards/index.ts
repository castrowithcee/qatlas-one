import type { Actor } from "@/lib/auth/actor";
import { statusMark } from "@/lib/catalogs/rules";
import { withActingAccount } from "@/lib/db";
import { knownPerson, withPlaces } from "@/lib/people";
import { writableIn, UUID } from "@/lib/people/scopes";
import { statement } from "@/lib/people/search";
import { selectTask, type Task } from "@/lib/tasks";
import { excerpt } from "./excerpt";
import type { PersonCard, TaskCard } from "./rules";

export * from "./rules";

/**
 * What a card tells of a person or a task that is pointed at. It shows nothing that the viewer does not see elsewhere.
 * Null both for what does not exist and for what the viewer may not see.
 */

/** As the search for people finds somebody, so the address only for whoever manages the members, and the own one. */
export async function getPersonCard(
  actor: Actor,
  workspaceId: string,
  accountId: string,
): Promise<PersonCard | null> {
  if (!UUID.test(workspaceId) || !UUID.test(accountId)) return null;
  return withActingAccount(actor, async (client) => {
    const found = await knownPerson(
      client,
      actor,
      workspaceId,
      accountId,
      true,
    );
    if (!found) return null;
    const [person] = await withPlaces(client, workspaceId, [found]);
    const parts = statement();
    const writable = writableIn(actor, workspaceId, parts.arg);
    const { rows } = await client.query<{
      agent: boolean;
      ownEmail: string | null;
      owner: string | null;
      canWrite: boolean;
    }>(
      `SELECT u.is_agent AS agent,
              CASE WHEN u.id = app.acting_account() AND NOT u.is_agent THEN u.email END AS "ownEmail",
              -- As in the list of the agents, and to who is responsible.
              (SELECT r.name FROM agent a JOIN auth_user r ON r.id = a.responsible_id
                WHERE a.user_id = u.id AND a.workspace_id = ${parts.arg(workspaceId)}::uuid AND a.deleted_at IS NULL
                  AND (app.may_manage_agents(a.workspace_id) OR a.responsible_id = app.acting_account())) AS owner,
              ${
                writable
                  ? `u.id <> app.acting_account() AND u.id IN (${writable.accounts})`
                  : "false"
              } AS "canWrite"
         FROM auth_user u WHERE u.id = ${parts.arg(accountId)}::uuid`,
      parts.values,
    );
    const more = rows[0]!;
    return {
      kind: "person",
      id: person!.id,
      name: person!.name,
      agent: more.agent,
      owner: more.owner,
      role: more.agent ? null : person!.role,
      external: !more.agent && person!.external,
      groups: person!.groups.map(({ name }) => name),
      email: more.agent ? null : (person!.email ?? more.ownEmail),
      canWrite: more.canWrite,
    };
  });
}

export async function getTaskCard(
  actor: Actor,
  taskId: string,
): Promise<TaskCard | null> {
  if (!UUID.test(taskId)) return null;
  return withActingAccount(actor, async (client) => {
    const { rows } = await client.query<{
      workspaceId: string;
      assignee: string | null;
      project: TaskCard["project"];
    }>(
      `SELECT t.workspace_id AS "workspaceId",
              (SELECT u.name FROM auth_user u WHERE u.id = t.assignee_id) AS assignee,
              (SELECT json_build_object('id', p.id, 'name', p.name)
                 FROM task_project tp JOIN project p ON p.id = tp.project_id
                WHERE tp.task_id = t.id AND app.has_project_permission(p.id, 'project.view')
                ORDER BY tp.grants DESC, p.id LIMIT 1) AS project
         FROM task t
        WHERE t.id = $1 AND t.deleted_at IS NULL AND app.has_task_permission(t.id, 'project.view')`,
      [taskId],
    );
    const found = rows[0];
    if (!found) return null;
    const task = (await selectTask(client, taskId, [
      "shortId",
      "title",
      "description",
      "status",
      "priority",
      "deadline",
    ])) as Task | null;
    if (!task) return null;
    const statuses = await client.query<{
      id: string;
      listId: string;
      name: string;
      category: "open" | "done" | "discarded";
      color: NonNullable<TaskCard["status"]>["color"] | null;
      active: boolean;
    }>(
      `SELECT id, list_id AS "listId", name, category, color, active FROM task_status
        WHERE workspace_id = $1 ORDER BY position, id`,
      [found.workspaceId],
    );
    const status = statuses.rows.find(({ id }) => id === task.status);
    return {
      kind: "task",
      id: taskId,
      workspaceId: found.workspaceId,
      project: found.project,
      shortId: task.shortId,
      title: task.title,
      status: status
        ? {
            name: status.name,
            category: status.category,
            mark: statusMark(statuses.rows, status.id, status.category),
            color: status.color ?? undefined,
          }
        : null,
      assignee: found.assignee,
      deadline: task.deadline,
      priority: task.priority,
      excerpt: excerpt(task.description),
    };
  });
}
