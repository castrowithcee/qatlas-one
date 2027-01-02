import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createBaseEntry } from "@/lib/bases";
import { createTask } from "@/lib/tasks";
import {
  createWorkflow,
  publishWorkflow,
  type WorkflowPlace,
  type WorkflowState,
} from "@/lib/workflows/operations";
import { carryOutNextStep } from "@/lib/workflows/run";
import { readWorkflow, type Workflow } from "@/lib/workflows/schema";
import {
  actor,
  admin,
  ids,
  setRole,
  setUp,
  sql,
  team,
  tearDown,
  ws,
} from "./persoenlicher-bereich-daten";
import { killWorker, startWorker } from "./stack";

// A project and a base for workflows. What runs there the test carries out itself, step by step: the worker is off
// meanwhile.

export const member = actor("member");
export const colleague = actor("colleague");
export const project: WorkflowPlace = { kind: "project", id: team.project };
export const base: WorkflowPlace = { kind: "base", id: team.base };
export const wines = {
  ...{ id: randomUUID(), name: randomUUID(), stock: randomUUID() },
  ...{ state: randomUUID(), low: randomUUID(), good: randomUUID() },
  ...{ due: randomUUID(), person: randomUUID() },
};
/** Another project of the workspace, for tasks that a workflow adds. */
export const orders = randomUUID();
export const agent = { ...member, tokenId: randomUUID() };

export async function setUpRuns(): Promise<void> {
  await killWorker();
  await setUpFlows();
}
/** The same while the worker goes on. */
export async function setUpFlows(): Promise<void> {
  setUp();
  const at = `'${ws.own}', '${team.base}'`;
  const field = (id: string, name: string, type: string, position: number) =>
    `('${id}', ${at}, '${wines.id}', '${name}', '${type}', ${type === "number" ? "'plain'" : "NULL"}, ${position})`;
  admin(`INSERT INTO app.project (id, workspace_id, name) VALUES ('${orders}', '${ws.own}', 'Bestellungen');
INSERT INTO app.place_member (place_id, workspace_id, kind, user_id, role_id)
  SELECT '${orders}', '${ws.own}', 'project', m, r.id FROM app.role r, unnest('{${ids.member},${ids.colleague}}'::uuid[]) m
   WHERE r.workspace_id IS NULL AND r.key = 'project_manager';
INSERT INTO app.base_table (id, workspace_id, base_id, name, position) VALUES ('${wines.id}', ${at}, 'Weine', 1);
INSERT INTO app.base_field (id, workspace_id, base_id, table_id, name, type, number_format, position) VALUES
  ${[
    field(wines.name, "Name", "text", 1),
    field(wines.stock, "Bestand", "number", 2),
    field(wines.state, "Zustand", "single_select", 3),
    field(wines.due, "Fällig", "date", 4),
    field(wines.person, "Wer", "person", 5),
  ].join(",")};
INSERT INTO app.base_field_option (id, workspace_id, base_id, table_id, field_id, name, color, position) VALUES
  ('${wines.low}', ${at}, '${wines.id}', '${wines.state}', 'Knapp', 'red', 1),
  ('${wines.good}', ${at}, '${wines.id}', '${wines.state}', 'Gut', 'green', 2);
INSERT INTO app.api_token (id, user_id, name, token_hash, prefix, can_automate)
  VALUES ('${agent.tokenId}', '${ids.member}', 'Automat', '${agent.tokenId}', 'x', true);`);
  for (const place of [team.project, team.base]) {
    setRole("member", "project_manager", place);
    setRole("colleague", "project_manager", place);
  }
  // What test.list yields.
  for (const title of ["1", "2", "3"]) await addTask(title);
}
export async function tearDownRuns(): Promise<void> {
  try {
    tearDownFlows();
  } finally {
    await startWorker();
  }
}
export const tearDownFlows = () => {
  clear();
  tearDown();
};
export const clear = () =>
  admin(`DELETE FROM app.automation WHERE workspace_id = '${ws.own}';`);

type Settings = Record<string, unknown>;
/** Steps as [id, type, settings], connections as "from.outlet > to". */
export function flow(
  steps: [string, string, Settings?][],
  ...connections: string[]
): Workflow {
  const read = readWorkflow({
    version: 1,
    steps: steps.map(([id, type, settings]) => ({ id, type, settings })),
    connections: connections.map((line) => {
      const [from = "", to] = line.split(" > ");
      const [step, outlet] = from.split(".");
      return { from: step, ...(outlet && { outlet }), to };
    }),
  });
  if (!read.ok) throw new Error(JSON.stringify(read.issues));
  return read.workflow;
}
export const create = (
  id: string,
  title: string,
  projectId: string = orders,
): [string, string, Settings] => [id, "task.create", { projectId, title }];
export const START: [string, string] = ["start", "task.created"];

export async function publish(
  document: Workflow,
  place = project,
  who: Parameters<typeof createWorkflow>[0] = member,
  before?: WorkflowState,
): Promise<WorkflowState> {
  let draft = before;
  if (!draft) {
    const made = await createWorkflow(who, place, { document });
    if (made.status !== "created") throw new Error(JSON.stringify(made));
    draft = made.workflow;
  }
  const done = await publishWorkflow(who, place, draft.id, draft.version);
  if (done.status !== "published") throw new Error(JSON.stringify(done));
  return done.workflow;
}

export async function addTask(title: string, fields = {}): Promise<string> {
  const made = await createTask(member, team.project, { title, ...fields });
  if (made.status !== "created") throw new Error(JSON.stringify(made));
  return made.task.id;
}

export async function addWine(values: Record<string, unknown>) {
  const made = await createBaseEntry(member, team.base, wines.id, {
    values: values as never,
  });
  if (made.status !== "created") throw new Error(JSON.stringify(made));
  return made.entry.id;
}
/** A webhook of the project for its tasks. Nobody listens at the address. */
export function addWebhook(): string {
  const id = randomUUID();
  admin(`INSERT INTO app.webhook (id, workspace_id, project_id, account_id, url, secret, events)
  VALUES ('${id}', '${ws.own}', '${team.project}', '${ids.member}', 'https://example.test/', '${id}', '{task.created}');`);
  return id;
}

/** Carries out what is due until nothing is, or only so many steps. */
export async function work(steps = 200): Promise<void> {
  for (let n = 0; n < steps; n++) if (!(await carryOutNextStep())) return;
}
/** As if the time had come for everything that waits. */
export const wake = (of: WorkflowState) =>
  admin(
    `UPDATE app.automation_run_step s SET started_at = s.started_at - interval '1 day' FROM app.automation_run w
      WHERE w.id = s.run_id AND w.automation_id = '${of.id}' AND s.status = 'running';
UPDATE app.automation_run SET next_attempt_at = now() WHERE automation_id = '${of.id}' AND status = 'waiting';`,
  );

/** The runs as "status reason", the oldest first. */
export const runs = (of: WorkflowState): string[] => {
  const all = sql(
    `SELECT string_agg(concat_ws(' ', status, reason), ';' ORDER BY seq) FROM app.automation_run WHERE automation_id = '${of.id}'`,
  );
  return all === "" ? [] : all.split(";");
};
/** The steps of all runs as "step/pass outlet status reason". */
export const steps = (of: WorkflowState): string[] => {
  const all = sql(
    `SELECT string_agg(s.step_id || CASE WHEN s.pass = '{}' THEN '' ELSE '/' || array_to_string(s.pass, '.') END
              || ' ' || concat_ws(' ', s.outlet, s.status, s.reason), ';' ORDER BY w.seq, s.n)
       FROM app.automation_run_step s JOIN app.automation_run w ON w.id = s.run_id WHERE w.automation_id = '${of.id}'`,
  );
  return all === "" ? [] : all.split(";");
};
/** The titles of the tasks in the other project, in the order in which they came. */
export const ordered = (): string[] => {
  const all = sql(
    `SELECT string_agg(t.title, ';' ORDER BY t.created_at, t.title) FROM app.task t JOIN app.task_project tp ON tp.task_id = t.id
      WHERE tp.project_id = '${orders}'`,
  );
  return all === "" ? [] : all.split(";");
};
/** Without workflows, and without what they have added. */
export const reset = () => {
  clear();
  admin(
    `DELETE FROM app.task WHERE id IN (SELECT task_id FROM app.task_project WHERE project_id = '${orders}');`,
  );
};

export const limit = (limits: object | null) =>
  admin(
    limits
      ? `INSERT INTO app.instance_setting (key, value) VALUES ('workflows.limits', '${JSON.stringify(limits)}')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = clock_timestamp();`
      : "DELETE FROM app.instance_setting WHERE key = 'workflows.limits';",
  );

export const expectRuns = (of: WorkflowState, ...expected: string[]) =>
  expect(runs(of), JSON.stringify(steps(of))).toEqual(expected);
