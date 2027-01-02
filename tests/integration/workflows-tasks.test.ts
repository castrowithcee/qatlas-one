import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { listAutomations } from "@/lib/automations";
import { TRIGGER_FIELDS } from "@/lib/automations/rules";
import { FIELD_TYPES, type FieldType } from "@/lib/fields/value";
import {
  addComment,
  addTaskToProject,
  changeComment,
  changeTask,
  createSection,
  createTask,
  deleteComment,
  getTask,
  moveTask,
  moveTaskToProject,
  removeSection,
  rescheduleTask,
  type Task,
} from "@/lib/tasks";
import { createWorkflow, publishWorkflow } from "@/lib/workflows/operations";
import type { Workflow } from "@/lib/workflows/schema";
import { testWorkflow } from "@/lib/workflows/test-run";
import { admin, ids, sql, team, ws } from "./persoenlicher-bereich-daten";
import {
  agent,
  clear,
  create,
  expectRuns,
  flow,
  member,
  ordered,
  orders,
  project,
  publish,
  reset,
  runs,
  setUpRuns,
  tearDownRuns,
  work,
} from "./workflows-run-daten";

// What happens to the tasks of a project and sets its workflows off, and the dates that a workflow sets.
vi.mock("@/lib/db", async () => import("./psql-db"));

const inOrders = { kind: "project", id: orders } as const;
const sections = {} as Record<"first" | "second" | "other", string>;
/** A field of each type in the project, and one that only the other project has. */
const fields = Object.fromEntries(
  [...FIELD_TYPES, "elsewhere"].map((type) => [type, randomUUID()]),
) as Record<FieldType | "elsewhere", string>;
const [red, blue, one, two] = Array.from({ length: 4 }, () => randomUUID());
const catalog = { label: randomUUID(), type: "", done: "", open: "" };
const mine = randomUUID();

async function done<T extends { status: string }, S extends T["status"]>(
  answer: Promise<T>,
  status: S,
): Promise<Extract<T, { status: S }>> {
  const result = await answer;
  expect(result.status, JSON.stringify(result)).toBe(status);
  return result as Extract<T, { status: S }>;
}

beforeAll(async () => {
  // An operation that moves dates signs how it is taken back.
  vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
  await setUpRuns();
  const add = async (place: string, name: string) =>
    (await done(createSection(member, place, { name }), "created")).section.id;
  sections.first = await add(team.project, "Offen");
  sections.second = await add(team.project, "In Arbeit");
  sections.other = await add(orders, "Lager");
  const definitions = Object.entries(fields).map(
    ([type, id]) =>
      `('${id}', '${ws.own}', 'Feld ${type}', '${type === "elsewhere" ? "text" : type}')`,
  );
  const bindings = Object.entries(fields).map(
    ([type, id], at) =>
      `('${ws.own}', '${type === "elsewhere" ? orders : team.project}', '${id}', 'task', ${at + 1})`,
  );
  admin(`INSERT INTO app.field_definition (id, workspace_id, name, type) VALUES ${definitions.join(",")};
INSERT INTO app.field_option (id, workspace_id, definition_id, name, color, position) VALUES
  ('${red}', '${ws.own}', '${fields.single_select}', 'Rot', 'red', 1), ('${blue}', '${ws.own}', '${fields.single_select}', 'Blau', 'blue', 2),
  ('${one}', '${ws.own}', '${fields.multi_select}', 'Eins', 'red', 1), ('${two}', '${ws.own}', '${fields.multi_select}', 'Zwei', 'blue', 2);
INSERT INTO app.project_field (workspace_id, project_id, definition_id, target, position) VALUES ${bindings.join(",")};
INSERT INTO app.label (id, workspace_id, name, color, position) VALUES ('${catalog.label}', '${ws.own}', 'Eilig ${catalog.label}', 'red', 99);
INSERT INTO app.agent (id, user_id, name) VALUES ('${mine}', '${ids.member}', 'Helfer');`);
  const first = (table: string, where: string) =>
    sql(
      `SELECT id FROM app.${table} WHERE workspace_id = '${ws.own}' AND active AND list_id =
         (SELECT ${table === "task_type" ? "type" : "status"}_list_id FROM app.project WHERE id = '${team.project}')
         AND ${where} ORDER BY position LIMIT 1`,
    );
  catalog.type = first("task_type", "true");
  catalog.done = first("task_status", "category = 'done'");
  catalog.open = first("task_status", "category = 'open'");
});
afterEach(reset);
afterAll(tearDownRuns);

/** A workflow of one trigger that adds a task with this title to the project for orders. */
const told = (
  type: string,
  settings: Record<string, unknown> = {},
  title = "{{start.task.title}}",
): Workflow =>
  flow([["start", type, settings], create("note", title)], "start > note");
const newTask = async (title: string, fields = {}, place = team.project) =>
  (await done(createTask(member, place, { title, ...fields }), "created")).task
    .id;
const read = async (id: string) => (await getTask(member, id)) as Task;
const versionOf = async (id: string) => (await read(id)).version;
const change = async (id: string, what: object, who = member) =>
  done(
    changeTask(who, id, { version: await versionOf(id), ...what }),
    "changed",
  );
const share = async (id: string, place: string = orders) =>
  done(addTaskToProject(member, id, place, await versionOf(id)), "ok");
const moveTo = (id: string, section: string | null, place = team.project) => {
  const version = Number(
    sql(
      `SELECT version FROM app.task_project WHERE task_id = '${id}' AND project_id = '${place}'`,
    ),
  );
  return done(moveTask(member, place, id, { version, section }), "moved");
};
const comment = async (id: string, body: string, who = member) =>
  (await done(addComment(who, id, body), "created")).comment;

describe("a task that comes into the project", () => {
  it("sets off where it comes to, with what comes along, and not where it is created", async () => {
    const here = await publish(told("task.added"));
    const there = await publish(told("task.added"), inOrders);
    const created = await publish(told("task.created"), inOrders);
    const task = await newTask("Neu");
    await newTask("Dort neu", {}, orders);
    await work();
    expectRuns(here);
    expectRuns(there);
    expectRuns(created, "done");

    const below = await newTask("Darunter");
    admin(
      `SELECT set_config('buketz.acting_account', '${ids.member}', false); SELECT app.set_task_parent('${below}', '${task}');`,
    );
    await share(task);
    // It is there already.
    await share(task);
    expectRuns(there, "waiting", "waiting");
    const moved = await newTask("Zieht um");
    await done(
      moveTaskToProject(member, moved, {
        ...{ from: team.project, to: orders },
        version: await versionOf(moved),
      }),
      "moved",
    );
    await work();
    expectRuns(there, "done", "done", "done");
    expectRuns(here);
    expectRuns(created, "done");
  });
});

describe("a task that is moved to a section", () => {
  it("counts in the project of the section alone, for any or for one section", async () => {
    const any = await publish(
      told("task.section_entered", {}, "{{start.section.name}}"),
    );
    const second = await publish(
      told("task.section_entered", {
        sectionId: sections.second.toUpperCase(),
      }),
    );
    const elsewhere = await publish(told("task.section_entered"), inOrders);
    const task = await newTask("Wandert");
    await share(task);
    await moveTo(task, sections.first);
    await moveTo(task, sections.second);
    // Out of a section is into none, and the order says nothing of a section.
    await moveTo(task, null);
    expectRuns(any, "waiting", "waiting");
    expectRuns(second, "waiting");
    expectRuns(elsewhere);

    await moveTo(task, sections.other, orders);
    expectRuns(any, "waiting", "waiting");
    expectRuns(elsewhere, "waiting");
    clear();

    const of = await publish(
      told("task.section_entered", {}, "{{start.section.name}}"),
    );
    await moveTo(task, sections.second);
    await work();
    expectRuns(of, "done");
    expect(ordered()).toContain("In Arbeit");
  });

  it("is none when a section is removed, and only takes one of the project", async () => {
    const gone = (
      await done(
        createSection(member, team.project, { name: "Bald weg" }),
        "created",
      )
    ).section;
    const task = await newTask("Bleibt");
    await moveTo(task, gone.id);
    const any = await publish(told("task.section_entered"));
    await done(
      removeSection(member, team.project, gone.id, gone.version),
      "removed",
    );
    expectRuns(any);
    const draft = await done(
      createWorkflow(member, project, {
        document: told("task.section_entered", { sectionId: sections.other }),
      }),
      "created",
    );
    const { id, version } = draft.workflow;
    expect(await publishWorkflow(member, project, id, version)).toMatchObject({
      status: "unusable",
      stepId: "start",
    });
  });
});

describe("a comment", () => {
  const TITLE = "{{start.comment.author}}: {{start.comment.text}}";

  it("sets off in every project of the task and is read again by each step", async () => {
    const here = await publish(told("task.commented", {}, TITLE));
    const there = await publish(told("task.commented", {}, TITLE), inOrders);
    const task = await newTask("Besprochen");
    await share(task);
    const written = await comment(task, "Erst so");
    const { version } = written;
    await done(
      changeComment(member, written.id, { body: "Dann anders", version }),
      "changed",
    );
    await comment(task, "Vom Agent", agent);
    await work();
    expectRuns(here, "done", "done");
    expectRuns(there, "done", "done");
    expect(
      ordered()
        .filter((title) => title.includes(": "))
        .sort(),
    ).toEqual([
      ...Array(2).fill("Agent ‚Automat‘ für Konto member: Vom Agent"),
      ...Array(2).fill("Konto member: Dann anders"),
    ]);
    expect(
      sql(
        `SELECT string_agg(s.data::text, '') FROM app.automation_run_step s JOIN app.automation_run w ON w.id = s.run_id
          WHERE w.automation_id = '${here.id}'`,
      ),
    ).not.toContain("anders");
  });

  it("is gone for the workflow once it is deleted, and deleting it sets nothing off", async () => {
    const of = await publish(told("task.commented", {}, TITLE));
    const written = await comment(await newTask("Still"), "Weg damit");
    await done(deleteComment(member, written.id, written.version), "deleted");
    await work();
    expectRuns(of, "failed comment_unavailable");
  });

  it("is the last one of the task in a test", async () => {
    const made = await done(
      createWorkflow(member, project, {
        document: told("task.commented", {}, TITLE),
      }),
      "created",
    );
    const task = await newTask("Probe");
    const test = () =>
      done(
        testWorkflow(member, project, made.workflow.id, {
          ...{ type: "task", id: task },
        }),
        "tested",
      );
    expect(await test()).toMatchObject({ reason: "comment_unavailable" });
    await comment(task, "Alt");
    await comment(task, "Neu");
    const tested = await test();
    expect(tested.outcome).toBe("done");
    expect(tested.steps[0]!.data.comment).toMatchObject({
      ...{ type: "comment", state: "visible", title: "Neu" },
    });
    expect(tested.steps[1]!.texts.title).toBe("Konto member: Neu");
  });
});

/** A new value for each field of a task, by its name in the history. */
const values = (): Record<string, unknown> => ({
  ...{ title: "Anders", type: catalog.type, priority: "high" },
  ...{ milestone: true, labels: [catalog.label], assignee: ids.member },
  ...{ agent: mine, planned: { date: "2091-05-10" } },
  deadline: { at: "2091-05-11T08:00:00.000Z", timeZone: "Europe/Berlin" },
});
const custom = (): Record<FieldType, unknown> => ({
  ...{ text: "Text", number: 12, date: "2091-05-12", checkbox: false },
  ...{ single_select: red, multi_select: [one, two], person: ids.member },
});
/** The change of one field. */
const changeOf = (field: string, value: unknown) =>
  field.startsWith("customFields.")
    ? { customFields: { [field.slice("customFields.".length)]: value } }
    : { [field]: value };

describe("a change of a field", () => {
  it("sets off for each of them, set and emptied, and never for a new task", async () => {
    const all = Object.entries({
      ...values(),
      ...Object.fromEntries(
        Object.entries(custom()).map(([type, value]) => [
          `customFields.${fields[type as FieldType]}`,
          value,
        ]),
      ),
    });
    expect(all.map(([field]) => field)).toEqual(
      expect.arrayContaining([...TRIGGER_FIELDS]),
    );
    const any = await publish(told("task.changed"));
    const status = await publish(told("task.status_changed"));
    const watching = new Map<string, string>();
    for (const [field] of all) {
      const of = await publish(told("task.field_changed", { field }));
      watching.set(field, of.id);
    }
    const count = (id: string) =>
      Number(
        sql(
          `SELECT count(*) FROM app.automation_run WHERE automation_id = '${id}'`,
        ),
      );
    const task = await newTask("Feld", {
      customFields: { [fields.text]: "x" },
    });
    const before = { type: (await read(task)).type, title: "Feld" };
    expect(count(any.id)).toBe(0);
    let changes = 0;
    for (const [field, value] of all) {
      await change(task, changeOf(field, value));
      expect(count(watching.get(field)!), field).toBe(1);
      const empty = {
        ...{ title: "Feld", priority: "none", milestone: false, labels: [] },
        ...before,
      }[field];
      await change(task, changeOf(field, empty ?? null));
      changes += 2;
      expect(count(any.id), field).toBe(changes);
    }
    for (const [field, id] of watching) expect(count(id), field).toBe(2);
    await change(task, { status: catalog.done });
    expect(count(status.id)).toBe(1);
    expect(count(any.id)).toBe(changes + 1);
  });

  it("is one for everything that is saved together, without the description and fields of other projects", async () => {
    const here = await publish(told("task.changed"));
    const there = await publish(told("task.changed"), inOrders);
    const task = await newTask("Zusammen");
    await share(task);
    await change(task, {
      ...{ title: "Gemeinsam", priority: "low", labels: [catalog.label] },
      customFields: { [fields.number]: 1, [fields.text]: "a" },
    });
    expectRuns(here, "waiting");
    expectRuns(there, "waiting");
    await change(task, { customFields: { [fields.elsewhere]: "b" } });
    expectRuns(here, "waiting");
    expectRuns(there, "waiting", "waiting");
    // As the job does that tells of a changed description.
    admin(`BEGIN;
SELECT set_config('buketz.acting_account', '${ids.member}', true);
INSERT INTO app.task_history (task_id, workspace_id, field, old_value, new_value)
  VALUES ('${task}', '${ws.own}', 'description', '{"length": 0}', '{"length": 9}');
COMMIT;`);
    await moveTo(task, sections.first);
    await comment(task, "Und dazu");
    expectRuns(here, "waiting");
    expectRuns(there, "waiting", "waiting");
    expect(
      sql(
        `SELECT count(DISTINCT occasion) FROM app.automation_run WHERE automation_id = '${there.id}'`,
      ),
    ).toBe("2");
  });

  it("is one for each of many tasks", async () => {
    const any = await publish(told("task.changed"));
    const priority = await publish(
      told("task.field_changed", { field: "priority", value: "high" }),
    );
    const moved = await publish(
      told("task.section_entered", { sectionId: sections.first }),
    );
    admin(`BEGIN;
SELECT set_config('buketz.acting_account', '${ids.member}', true);
CREATE TEMPORARY TABLE many ON COMMIT DROP AS SELECT gen_random_uuid() AS id FROM generate_series(1, 2000);
INSERT INTO app.task_project (task_id, project_id, workspace_id) SELECT id, '${team.project}', '${ws.own}' FROM many;
INSERT INTO app.task (id, workspace_id, title, status_id) SELECT id, '${ws.own}', 'Viele', '${catalog.open}' FROM many;
INSERT INTO app.task_history (task_id, workspace_id, field, old_value, new_value)
  SELECT m.id, '${ws.own}', f.field, to_jsonb(f.old), to_jsonb(f.new)
    FROM many m, (VALUES ('priority', 'none', 'high'), ('title', 'a', 'b')) f (field, old, new);
INSERT INTO app.task_history (task_id, workspace_id, field, old_value, new_value)
  SELECT m.id, '${ws.own}', 'section', '{"project": "${team.project}", "section": null}', '{"project": "${team.project}", "section": "${sections.first}"}'
    FROM many m;
COMMIT;`);
    for (const of of [any, priority, moved]) {
      expect(new Set(runs(of))).toEqual(new Set(["waiting"]));
      expect(runs(of)).toHaveLength(2000);
    }
    clear();
    admin(
      `DELETE FROM app.task WHERE workspace_id = '${ws.own}' AND title = 'Viele';`,
    );
  });

  it("is none in an import", async () => {
    const all = [];
    for (const type of ["task.changed", "task.commented", "task.added"]) {
      all.push(await publish(told(type)), await publish(told(type), inOrders));
    }
    const task = await newTask("Übernommen");
    admin(`BEGIN;
SELECT set_config('buketz.acting_account', '${ids.member}', true), set_config('buketz.webhooks', 'off', true);
INSERT INTO app.task_project (task_id, project_id, workspace_id) VALUES ('${task}', '${orders}', '${ws.own}');
INSERT INTO app.task_history (task_id, workspace_id, field, new_value) VALUES
  ('${task}', '${ws.own}', 'projects', '"${orders}"'), ('${task}', '${ws.own}', 'title', '"x"');
INSERT INTO app.task_comment (task_id, workspace_id, body) VALUES ('${task}', '${ws.own}', 'Alt');
COMMIT;`);
    for (const of of all) expectRuns(of);
  });
});

describe("a date that a workflow sets", () => {
  /** As the worker does once a minute. */
  const raise = (moment: string) =>
    admin(`SELECT app.raise_due_automations('${moment}');`);
  const setDate = (field: string, value: unknown, trigger = "task.created") =>
    flow(
      [
        ["start", trigger],
        ["set", "task.set_field", { task: "start.task", field, value }],
      ],
      "start > set",
    );
  const reached = (field: "planned" | "deadline") =>
    publish(told(`task.${field}_reached`));

  it.each(["planned", "deadline"] as const)(
    "sets nothing off when it comes (%s), until somebody sets it",
    async (field) => {
      const due = await reached(field);
      const changed = await publish(told("task.changed"));
      const sets = await publish(setDate(field, "2091-06-10"));
      const task = await newTask("Kette");
      await work();
      expectRuns(sets, "done");
      expect((await read(task))[field]).toEqual({ date: "2091-06-10" });
      // Neither at once nor when the day has come, also for a workflow that is newer than the date.
      const newer = await reached(field);
      raise("2091-06-10T12:00:00Z");
      for (const of of [due, newer, changed]) expectRuns(of);

      // Another date of the task and everything else leave it as it is.
      const other = field === "planned" ? "deadline" : "planned";
      await done(
        rescheduleTask(member, task, {
          version: await versionOf(task),
          [other]: { date: field === "planned" ? "2091-06-20" : "2091-06-01" },
        }),
        "ok",
      );
      await change(task, { priority: "high" });
      await share(task);
      raise("2091-06-10T12:01:00Z");
      for (const of of [due, newer]) expectRuns(of);

      // The same day, by a person.
      await change(task, { [field]: { date: "2091-06-10" } });
      raise("2091-06-10T12:02:00Z");
      raise("2091-06-10T12:03:00Z");
      for (const of of [due, newer]) expectRuns(of, "waiting");
    },
  );

  it("counts again with another day, and by an operation that moves dates", async () => {
    const due = await reached("deadline");
    await publish(setDate("deadline", "2091-06-10"));
    const [moved, kept] = [
      await newTask("Verschoben"),
      await newTask("Gleich"),
    ];
    await work();
    await change(moved, { deadline: { date: "2091-06-09" } });
    await done(
      rescheduleTask(member, kept, {
        version: await versionOf(kept),
        deadline: { date: "2091-06-10" },
      }),
      "ok",
    );
    raise("2091-06-09T12:00:00Z");
    expectRuns(due, "waiting");
    raise("2091-06-10T12:00:00Z");
    expectRuns(due, "waiting", "waiting");
  });

  it("is noted with the change of the task, whenever its history is written", async () => {
    const due = await reached("planned");
    const task = await newTask("Ohne Verlauf");
    const write = (automation: string) =>
      admin(`BEGIN;
SELECT set_config('buketz.automation', '${automation}', true);
UPDATE app.task SET planned_date = '2091-06-1${automation ? 1 : 2}' WHERE id = '${task}';
COMMIT;`);
    write(due.id);
    // A later job, which knows nothing of the workflow.
    admin(`BEGIN;
SELECT set_config('buketz.acting_account', '${ids.member}', true);
INSERT INTO app.task_history (task_id, workspace_id, field, new_value) VALUES ('${task}', '${ws.own}', 'planned', '{"date": "2091-06-11"}');
COMMIT;`);
    raise("2091-06-11T12:00:00Z");
    expectRuns(due);
    write("");
    raise("2091-06-12T12:00:00Z");
    expectRuns(due, "waiting");
  });

  it("is a day, a date of an earlier step with its time, or none", async () => {
    const task = await newTask("Quelle", {
      deadline: { at: "2091-06-10T08:30:00.000Z", timeZone: "Europe/Berlin" },
      customFields: { [fields.date]: "2091-07-01", [fields.text]: "bald" },
    });
    const set = async (field: string, value: unknown) => {
      const of = await publish(setDate(field, value, "task.status_changed"));
      const { status } = await read(task);
      await change(task, {
        status: status === catalog.done ? catalog.open : catalog.done,
      });
      await work();
      const [result] = runs(of);
      clear();
      return [result, (await read(task))[field as "planned"]];
    };
    expect(await set("planned", { data: "start.task.deadline" })).toMatchObject(
      ["done", { at: "2091-06-10T08:30:00.000Z" }],
    );
    const custom = `start.task.customFields.${fields.date}`;
    expect(await set("planned", { data: custom })).toEqual([
      "done",
      { date: "2091-07-01" },
    ]);
    expect(await set("planned", "2091-07-01")).toEqual([
      "done unchanged",
      { date: "2091-07-01" },
    ]);
    const text = `start.task.customFields.${fields.text}`;
    expect(await set("planned", { data: text })).toEqual([
      "failed value_unavailable",
      { date: "2091-07-01" },
    ]);
    expect(await set("planned", null)).toEqual(["done", null]);
    expect(await set("deadline", { data: "start.task.planned" })).toEqual([
      "done",
      null,
    ]);

    for (const value of ["2091-02-30", "bald", 5, true]) {
      const draft = await done(
        createWorkflow(member, project, {
          document: setDate("planned", value),
        }),
        "created",
      );
      const { id, version } = draft.workflow;
      expect(
        await publishWorkflow(member, project, id, version),
        String(value),
      ).toMatchObject({ status: "unusable", stepId: "set" });
    }
  });
});

describe("the former endpoint for rules", () => {
  it("shows them as no rule, which is only read", async () => {
    await publish(told("task.added"));
    await publish(
      flow(
        [
          ["start", "task.created"],
          [
            "set",
            "task.set_field",
            { task: "start.task", field: "planned", value: null },
          ],
        ],
        "start > set",
      ),
    );
    const { items } = await done(listAutomations(member, team.project), "ok");
    const none = {
      readOnly: true,
      active: true,
      isPublished: true,
      action: null,
    };
    expect(items).toMatchObject([
      { ...none, trigger: null },
      { ...none, trigger: { type: "task.created" } },
    ]);
  });
});
