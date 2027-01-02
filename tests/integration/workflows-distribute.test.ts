import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { testWorkflow } from "@/lib/workflows/test-run";
import { got } from "./bases-papierkorb-daten";
import { ids, sql } from "./persoenlicher-bereich-daten";
import { set, type Step } from "./workflows-entries-daten";
import {
  addTask,
  clear,
  expectRuns,
  flow,
  member,
  project,
  publish,
  setUpRuns,
  START,
  steps,
  tearDownRuns,
  work,
} from "./workflows-run-daten";
import { here, label, read, setUpTaskFields } from "./workflows-task-daten";

// A workflow as people build it: new tasks are handed out by their type and priority. Urgent bugs go to somebody who
// hears of it, other bugs stay open, ideas get a label. A test says what then happens.
vi.mock("@/lib/db", async () => import("./psql-db"));

let idea = "";
beforeAll(async () => {
  await setUpRuns();
  await setUpTaskFields();
  idea = sql(
    `INSERT INTO app.task_type (workspace_id, list_id, name, position)
     SELECT workspace_id, list_id, 'Idee', 50 FROM app.task_type WHERE id = '${here.Fehler}' RETURNING id`,
  ).split("\n")[0]!;
}, 120_000);
afterEach(clear);
afterAll(tearDownRuns);

const change = (id: string, field: string, value: unknown): Step => [
  id,
  "task.change",
  { tasks: "start.task", values: [set(field, value)] },
];
const distribute = () =>
  flow(
    [
      START,
      [
        "kind",
        "flow.switch",
        {
          data: "start.task.type",
          cases: [
            { outlet: "bug", values: [here.Fehler] },
            { outlet: "idea", values: [idea] },
          ],
        },
      ],
      [
        "urgent",
        "flow.if",
        {
          match: "all",
          conditions: [
            {
              ...{ data: "start.task.priority", comparison: "eq" },
              values: ["high"],
            },
          ],
        },
      ],
      change("assign", "assignee", ids.colleague),
      ["tell", "notification.send", { to: ids.colleague, about: "start.task" }],
      change("open", "status", here.Offen),
      change("label", "labels", [label.ideas]),
    ],
    "start > kind",
    "kind.bug > urgent",
    "urgent.met > assign",
    "assign > tell",
    "urgent.otherwise > open",
    "kind.idea > label",
  );

it.each([
  {
    title: "Warenkorb leert sich beim Neuladen",
    fields: () => ({ type: here.Fehler, priority: "high" }),
    way: [
      ...["start next done", "kind bug done", "urgent met done"],
      ...["assign next done", "tell next done"],
    ],
    after: () => ({ assignee: ids.colleague, labels: [], version: 2 }),
    told: "1",
  },
  {
    title: "Geschenkkarten anbieten",
    fields: () => ({ type: idea, priority: "low" }),
    way: ["start next done", "kind idea done", "label next done"],
    after: () => ({ assignee: null, labels: [label.ideas], version: 2 }),
    told: "0",
  },
  {
    title: "Rand ist schief",
    fields: () => ({ type: here.Fehler, status: here["In Arbeit"] }),
    way: [
      ...["start next done", "kind bug done", "urgent otherwise done"],
      "open next done",
    ],
    after: () => ({ status: here.Offen, assignee: null, labels: [] }),
    told: "0",
  },
])(
  "goes the same way in a test and in earnest: $title",
  async ({ title, fields, way, after, told }) => {
    const before = await addTask(title, fields());
    const of = await publish(distribute());
    const standing = await read(before);
    const tested = got(
      await testWorkflow(member, project, of.id, { type: "task", id: before }),
      "tested",
    );
    expect(tested).toMatchObject({ outcome: "done", reason: null });
    expect(
      (
        tested.steps as { stepId: string; outlet: string; status: string }[]
      ).map(({ stepId, outlet, status }) => `${stepId} ${outlet} ${status}`),
    ).toEqual(way);
    expect(await read(before)).toEqual(standing);

    const task = await addTask(title, fields());
    await work();
    expectRuns(of, "done");
    expect(steps(of)).toEqual(way);
    expect(await read(task)).toMatchObject(after());
    expect(
      sql(
        `SELECT count(*) FROM app.job WHERE type = 'notifications.deliver' AND payload @> '{"event": "automation", "taskId": "${task}", "recipientId": "${ids.colleague}"}'`,
      ),
    ).toBe(told);
  },
);
