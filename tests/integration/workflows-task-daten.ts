import { randomUUID } from "node:crypto";
import type { Actor } from "@/lib/auth/actor";
import { FIELD_TYPES, type FieldType } from "@/lib/fields/value";
import { createSection, getTask, type Task } from "@/lib/tasks";
import type { WorkflowState } from "@/lib/workflows/operations";
import type { Workflow } from "@/lib/workflows/schema";
import { got } from "./bases-papierkorb-daten";
import { admin, ids, sql, team, ws } from "./persoenlicher-bereich-daten";
import { entry, first, withOwnLists } from "./status-lists-data";
import type { Step } from "./workflows-entries-daten";
import {
  addTask,
  flow,
  member,
  orders,
  publish,
  START,
  work,
} from "./workflows-run-daten";

// What the tests of the steps for tasks share: the project has a field of every type, and the other one, the project for
// orders, has lists of statuses and types of its own and no field but one.

const made = () => randomUUID();
export const field = Object.fromEntries(
  [...FIELD_TYPES, "elsewhere"].map((type) => [type, made()]),
) as Record<FieldType | "elsewhere", string>;
/** As steps name it. */
export const at = (name: keyof typeof field) => `customFields.${field[name]}`;
export const option = { red: made(), blue: made(), one: made(), two: made() };
export const label = { ideas: made(), urgent: made() };
export const mine = made();
export type Entries = Record<string, string>;
/** The statuses and types of the project, which are those of the workspace, and those of the other one. */
export const here = {} as Entries;
export const there = {} as Entries;
export const section = {} as Record<"open" | "doing" | "store", string>;

export async function setUpTaskFields(): Promise<void> {
  const fields = Object.entries(field);
  const typeOf = (name: string) => (name === "elsewhere" ? "text" : name);
  admin(`INSERT INTO app.field_definition (id, workspace_id, name, type) VALUES
  ${fields.map(([name, id]) => `('${id}', '${ws.own}', 'Feld ${name}', '${typeOf(name)}')`).join(",")};
INSERT INTO app.field_option (id, workspace_id, definition_id, name, color, position) VALUES
  ('${option.red}', '${ws.own}', '${field.single_select}', 'Rot', 'red', 1), ('${option.blue}', '${ws.own}', '${field.single_select}', 'Blau', 'blue', 2),
  ('${option.one}', '${ws.own}', '${field.multi_select}', 'Eins', 'red', 1), ('${option.two}', '${ws.own}', '${field.multi_select}', 'Zwei', 'blue', 2);
INSERT INTO app.project_field (workspace_id, project_id, definition_id, target, position) VALUES
  ${fields.map(([name, id], n) => `('${ws.own}', '${name === "elsewhere" ? orders : team.project}', '${id}', 'task', ${n + 1})`).join(",")};
INSERT INTO app.label (id, workspace_id, name, color, position) VALUES
  ('${label.ideas}', '${ws.own}', 'Ideen', 'blue', 98), ('${label.urgent}', '${ws.own}', 'Eilig', 'red', 99);
INSERT INTO app.agent (id, user_id, name) VALUES ('${mine}', '${ids.member}', 'Helfer');`);
  const shared = first();
  const own = withOwnLists(orders);
  const fill = (to: Entries, lists: typeof own, kind: "status" | "type") => {
    const names = sql(
      `SELECT string_agg(name, ';') FROM app.task_${kind} WHERE list_id = '${lists[kind]}'`,
    );
    for (const name of names.split(";")) {
      to[name] = entry(kind, lists[kind], name);
    }
  };
  for (const kind of ["type", "status"] as const) {
    fill(here, shared, kind);
    fill(there, own, kind);
  }
  const add = async (place: string, name: string) =>
    got(await createSection(member, place, { name }), "created").section.id;
  section.open = await add(team.project, "Offen");
  section.doing = await add(team.project, "In Arbeit");
  section.store = await add(orders, "Lager");
}

/** One step after the other behind the trigger for a new task. */
export const chain = (...more: Step[]): Workflow =>
  flow(
    [START, ...more],
    ...more.map(([id], n) => `${more[n - 1]?.[0] ?? START[0]} > ${id}`),
  );

/** Publishes it for the project, adds a task there and carries out what follows. */
export async function startedBy(
  document: Workflow,
  title = "Auslöser",
  fields: object = {},
  who: Actor = member,
): Promise<{ of: WorkflowState; task: string }> {
  const of = await publish(document, undefined, who);
  const task = await addTask(title, fields);
  await work();
  return { of, task };
}

export const read = async (id: string) => (await getTask(member, id)) as Task;
/** The sections of a task, those of each project that has one. */
export const sectionsOf = (task: string): string[] => {
  const all = sql(
    `SELECT string_agg(s.name, ';' ORDER BY s.name) FROM app.task_project tp JOIN app.project_section s ON s.id = tp.section_id
      WHERE tp.task_id = '${task}'`,
  );
  return all === "" ? [] : all.split(";");
};
export const projectsOf = async (task: string) =>
  (await read(task)).projects.map(({ id }) => id).sort();
/** The fields of which the history of the task tells, in their order, and whether a workflow did it. */
export const toldOf = (task: string): string[] =>
  sql(
    `SELECT string_agg(field || CASE WHEN automation_id IS NULL THEN '' ELSE '*' END, ' ' ORDER BY seq) FROM app.task_history WHERE task_id = '${task}'`,
  ).split(" ");
