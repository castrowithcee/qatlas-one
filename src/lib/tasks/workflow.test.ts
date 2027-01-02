import { describe, expect, it } from "vitest";
import { WORKFLOW_DIRECTORY } from "@/lib/workflows/areas";
import { checkWorkflow } from "@/lib/workflows/check";
import { withReferences } from "@/lib/workflows/references";
import { readWorkflow, type Workflow } from "@/lib/workflows/schema";

const uuid = (n: number) =>
  `0b6f5c1e-1111-4222-8333-${String(n).padStart(12, "0")}`;
const [PROJECT, FIELD, STATUS, SECTION, AGENT] = [1, 2, 3, 4, 5].map(uuid) as [
  string,
  string,
  string,
  string,
  string,
];
const CUSTOM = `customFields.${FIELD}`;

type Step = [string, string, Record<string, unknown>];
const START: Step = ["start", "task.created", {}];
/** One step after the other. */
function line(...steps: Step[]): Workflow {
  const read = readWorkflow({
    version: 1,
    steps: steps.map(([id, type, settings]) => ({ id, type, settings })),
    connections: steps
      .slice(1)
      .map(([to], at) => ({ from: steps[at]![0], to })),
  });
  if (!read.ok) throw new Error(JSON.stringify(read.issues));
  return read.workflow;
}
const check = (...steps: Step[]) =>
  checkWorkflow(line(START, ...steps), "project", WORKFLOW_DIRECTORY).map(
    ({ code, stepId, setting, value }) =>
      [code, stepId, setting, value].filter((part) => part !== null).join(" "),
  );

describe("the steps for tasks", () => {
  it("take fixed values, texts, data and what earlier steps brought", () => {
    expect(
      check(
        [
          "find",
          "task.search",
          {
            ...{ projectId: PROJECT, match: "any" },
            filter: [
              { field: "status", comparison: "eq", values: [STATUS, null] },
              {
                ...{ field: "deadline", comparison: "lt" },
                values: [{ data: "start.day" }],
              },
              { field: CUSTOM, comparison: "contains", values: ["x"] },
            ],
            sort: [{ field: "priority", descending: true }, { field: CUSTOM }],
          },
        ],
        ["new", "task.create", { projectId: PROJECT, title: "x" }],
        [
          "full",
          "task.create",
          {
            ...{ projectId: PROJECT, title: "{{find.count}}" },
            description: "{{new.task.title}}",
            values: [
              { field: "agent", value: AGENT },
              { field: "planned", value: { data: "start.task.deadline" } },
              { field: CUSTOM, value: { text: "{{start.day}}" } },
            ],
            sectionId: SECTION,
          },
        ],
        ["below", "task.create_subtask", { parent: "full.task", title: "y" }],
        [
          "change",
          "task.change",
          { tasks: "find.tasks", values: [{ field: "title", value: "z" }] },
        ],
        [
          "say",
          "task.comment",
          { task: "below.task", text: "{{start.task.title}}" },
        ],
        [
          "out",
          "task.move_to_section",
          { tasks: "find.tasks", projectId: PROJECT },
        ],
        [
          "add",
          "task.add_to_project",
          { tasks: "new.task", projectId: PROJECT, sectionId: SECTION },
        ],
        [
          "move",
          "task.move_to_project",
          { tasks: "new.task", fromProjectId: SECTION, projectId: PROJECT },
        ],
      ),
    ).toEqual([]);
    expect(check(["find", "task.search", {}])).toEqual([]);
  });

  it("are told apart from what has another form", () => {
    for (const field of ["section", "status.name", "customFields.x", FIELD]) {
      const filter = [{ field, comparison: "eq", values: ["x"] }];
      expect(check(["it", "task.search", { filter }]), field).toEqual([
        "invalid_setting it filter",
      ]);
      const values = [{ field, value: "x" }];
      expect(
        check(["it", "task.change", { tasks: "start.task", values }]),
      ).toEqual(["invalid_setting it values"]);
    }
    expect(
      check(["it", "task.search", { sort: [{ field: "labels" }] }]),
    ).toEqual(["invalid_setting it sort"]);
    // Only a change has a title among its fields, a new task has it apart.
    expect(
      check([
        "it",
        "task.create",
        {
          ...{ projectId: PROJECT, title: "x" },
          values: [{ field: "title", value: "y" }],
        },
      ]),
    ).toEqual(["invalid_setting it values"]);
  });

  it("know only data that comes before, and of which kind it is", () => {
    expect(
      check(
        ["find", "task.search", {}],
        ["say", "task.comment", { task: "find.tasks", text: "x" }],
        ["below", "task.create_subtask", { parent: "start.day", title: "x" }],
        [
          "change",
          "task.change",
          {
            tasks: "say.comment",
            values: [{ field: "title", value: { data: "later.task.title" } }],
          },
        ],
      ),
    ).toEqual([
      "unfit_data say task find.tasks",
      "unfit_data below parent start.day",
      "unfit_data change tasks say.comment",
      "unknown_data change values later.task.title",
    ]);
  });
});

describe("the ids in them", () => {
  const given = (next: (id: string) => string) =>
    line(
      START,
      [
        "find",
        "task.search",
        {
          projectId: next(PROJECT),
          filter: [
            { field: "status", comparison: "eq", values: [next(STATUS)] },
            {
              ...{ field: `customFields.${next(FIELD)}`, comparison: "ne" },
              values: [{ data: `start.task.customFields.${next(FIELD)}` }],
            },
          ],
        },
      ],
      [
        "move",
        "task.move_to_project",
        {
          ...{ tasks: "find.tasks", fromProjectId: next(PROJECT) },
          ...{ projectId: next(PROJECT), sectionId: next(SECTION) },
        },
      ],
      [
        "change",
        "task.change",
        {
          tasks: "find.tasks",
          values: [
            { field: "status", value: next(STATUS) },
            {
              field: `customFields.${next(FIELD)}`,
              value: { text: `{{start.task.customFields.${next(FIELD)}}}!` },
            },
          ],
        },
      ],
    );
  const carried = (known: (id: string) => string | undefined) =>
    withReferences(
      given((id) => id),
      {
        ...{ object: (_, id) => known(id), field: known, person: known },
        value: (value) => known(value as string),
      },
    );

  it("are all replaced, or the workflow stays out", () => {
    const next = (id: string) => id.replace("0b6f5c1e", "ffffffff");
    expect(carried(next)).toEqual(given(next));
    for (const gone of [PROJECT, FIELD, STATUS, SECTION]) {
      expect(
        carried((id) => (id === gone ? undefined : id)),
        gone,
      ).toBeNull();
    }
  });
});
