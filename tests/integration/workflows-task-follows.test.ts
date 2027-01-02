import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { removeSection } from "@/lib/tasks";
import { getWorkflow, type WorkflowPlace } from "@/lib/workflows/operations";
import { got } from "./bases-papierkorb-daten";
import { admin, sql, team } from "./persoenlicher-bereich-daten";
import { set, when } from "./workflows-entries-daten";
import {
  addTask,
  create,
  expectRuns,
  flow,
  member,
  orders,
  project,
  publish,
  reset,
  setUpRuns,
  tearDownRuns,
  work,
} from "./workflows-run-daten";
import {
  chain,
  here,
  section,
  setUpTaskFields,
  startedBy,
} from "./workflows-task-daten";

// What the steps for tasks set off, which is nothing, and what a section that is gone does to a workflow which waits for
// tasks to get there.
vi.mock("@/lib/db", async () => import("./psql-db"));

const inOrders: WorkflowPlace = { kind: "project", id: orders };
const told = (type: string, settings = {}) =>
  flow([["start", type, settings], create("note", "Bemerkt")], "start > note");

beforeAll(async () => {
  await setUpRuns();
  await setUpTaskFields();
}, 120_000);
afterEach(reset);
afterAll(tearDownRuns);

it("sets off no other workflow, neither at once nor when a date comes", async () => {
  const types = ["changed", "commented", "added", "section_entered"];
  const watching = [
    await publish(told("task.created"), inOrders),
    await publish(told("task.status_changed", { value: here.Erledigt })),
  ];
  for (const type of types) {
    watching.push(
      await publish(told(`task.${type}`)),
      await publish(told(`task.${type}`), inOrders),
    );
  }
  const due = await publish(told("task.planned_reached"));
  const dates = [set("planned", "2091-03-01"), set("deadline", "2091-03-01")];
  const { of } = await startedBy(
    chain(
      [
        "new",
        "task.create",
        {
          ...{ projectId: team.project, title: "Neu" },
          ...{ values: dates, sectionId: section.open },
        },
      ],
      create("there", "Drüben"),
      ["below", "task.create_subtask", { parent: "new.task", title: "Tief" }],
      [
        "change",
        "task.change",
        {
          tasks: "start.task",
          values: [...dates, set("title", "B"), set("status", here.Erledigt)],
        },
      ],
      ["say", "task.comment", { task: "start.task", text: "Hallo" }],
      [
        "here",
        "task.move_to_section",
        {
          ...{ tasks: "start.task", projectId: team.project },
          sectionId: section.doing,
        },
      ],
      [
        "add",
        "task.add_to_project",
        {
          ...{ tasks: "start.task", projectId: orders },
          sectionId: section.store,
        },
      ],
      [
        "find",
        "task.search",
        { projectId: team.project, filter: [when("title", "eq", "Neu")] },
      ],
      [
        "move",
        "task.move_to_project",
        {
          ...{ tasks: "find.tasks", fromProjectId: team.project },
          projectId: orders,
        },
      ],
    ),
  );
  expectRuns(of, "done");
  sql(`DELETE FROM app.automation WHERE id = '${of.id}'`);
  // One that somebody has added counts.
  await addTask("Von Hand", { planned: { date: "2091-03-01" } });
  admin("SELECT app.raise_due_automations('2091-03-01T12:00:00Z');");
  await work();
  for (const other of watching) expectRuns(other);
  expectRuns(due, "done");
});

it("stops a workflow that waits for a section which is gone, and no other one", async () => {
  const waits = await publish(
    told("task.section_entered", { sectionId: section.doing }),
  );
  const any = await publish(told("task.section_entered"));
  const version = Number(
    sql(
      `SELECT version FROM app.project_section WHERE id = '${section.doing}'`,
    ),
  );
  got(
    await removeSection(member, team.project, section.doing, version),
    "removed",
  );
  sql("SELECT app.tend_automations()");
  const reasonOf = async ({ id }: { id: string }) =>
    got(await getWorkflow(member, project, id), "ok").workflow.pauseReason;
  expect(await reasonOf(waits)).toBe("section_unavailable");
  expect(await reasonOf(any)).toBeNull();
});
