import { describe, expect, it } from "vitest";
import { WORKFLOW_DIRECTORY } from "@/lib/workflows/areas";
import { checkWorkflow } from "@/lib/workflows/check";
import { withReferences } from "@/lib/workflows/references";
import { readWorkflow, type Workflow } from "@/lib/workflows/schema";

const uuid = (n: number) =>
  `0b6f5c1e-1111-4222-8333-${String(n).padStart(12, "0")}`;
const [TABLE, STATE, LINK, NAME, OPEN] = [1, 2, 3, 4, 5].map(uuid) as [
  string,
  string,
  string,
  string,
  string,
];

type Step = [string, string, Record<string, unknown>];
const START: Step = ["start", "entry.created", { tableId: TABLE }];
const SEARCH: Step = ["find", "entry.search", { tableId: TABLE }];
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
  checkWorkflow(line(START, ...steps), "project", WORKFLOW_DIRECTORY)
    .filter(({ code }) => code !== "wrong_place")
    .map(({ code, stepId, setting, value }) =>
      [code, stepId, setting, value].filter((part) => part !== null).join(" "),
    );
const searching = (settings: Record<string, unknown>) =>
  check(["find", "entry.search", { tableId: TABLE, ...settings }]);

describe("the steps for entries", () => {
  it("take fixed values, texts, data and what earlier steps brought", () => {
    expect(
      check(
        [
          "find",
          "entry.search",
          {
            ...{ tableId: TABLE, match: "any" },
            filter: [
              { field: STATE, comparison: "eq", values: [OPEN, null] },
              {
                field: LINK,
                comparison: "eq",
                values: [{ data: "start.entry" }],
              },
              {
                field: NAME,
                comparison: "contains",
                values: [{ text: "{{start.entry.name}}" }],
              },
            ],
            sort: [{ field: NAME }, { field: STATE, descending: true }],
          },
        ],
        [
          "new",
          "entry.create",
          {
            tableId: TABLE,
            values: [
              { field: NAME, value: { text: "{{find.count}} {{find.more}}" } },
              { field: LINK, value: { data: "find.entries" } },
            ],
          },
        ],
        [
          "change",
          "entry.change",
          { entries: "find.entries", values: [{ field: STATE, value: null }] },
        ],
        [
          "link",
          "entry.link",
          {
            ...{ entries: "new.entry", fieldId: LINK, mode: "add" },
            targets: { data: "find.entries" },
          },
        ],
        ["delete", "entry.delete", { entries: "start.entry" }],
      ),
    ).toEqual([]);
    expect(searching({})).toEqual([]);
  });

  it("are told apart from what has another form", () => {
    const one = { field: NAME, comparison: "eq", values: ["a"] };
    for (const settings of [
      { filter: [{ ...one, field: "name" }] },
      { filter: [{ ...one, comparison: "like" }] },
      { filter: [{ ...one, comparison: "lt", values: [1, 2] }] },
      { filter: [{ ...one, values: [] }] },
      { filter: [{ ...one, values: [{}] }] },
      { filter: { match: "all", conditions: [one] } },
    ]) {
      expect(searching(settings), JSON.stringify(settings)).toEqual([
        "invalid_setting find filter",
      ]);
    }
    for (const sort of [
      [{ field: NAME }, { field: NAME.toUpperCase() }],
      [{ field: NAME, direction: "desc" }],
      [NAME],
    ]) {
      expect(searching({ sort })).toEqual(["invalid_setting find sort"]);
    }
    for (const values of [
      [{ field: NAME }],
      [{ field: NAME, value: 1, more: 1 }],
      [
        { field: NAME, value: 1 },
        { field: NAME, value: 2 },
      ],
    ]) {
      expect(
        check(["new", "entry.create", { tableId: TABLE, values }]),
      ).toEqual(["invalid_setting new values"]);
    }
  });

  it("know only data that comes before, and of which kind it is", () => {
    expect(
      check(
        SEARCH,
        ["change", "entry.change", { entries: "start.table", values: [] }],
        ["tell", "notification.send", { to: OPEN, about: "find.entries" }],
        [
          "new",
          "task.create",
          { projectId: TABLE, title: "{{find.entries}} {{find.name}}" },
        ],
        ["delete", "entry.delete", { entries: "later.entry" }],
      ),
    ).toEqual([
      "unfit_data change entries start.table",
      "missing_setting change values",
      "unfit_data tell about find.entries",
      "unfit_data new title find.entries",
      "unknown_data new title find.name",
      "unknown_data delete entries later.entry",
    ]);
  });
});

describe("the ids in them", () => {
  const given = (next: (id: string) => string) =>
    line(
      ["start", "entry.created", { tableId: next(TABLE) }],
      [
        "find",
        "entry.search",
        {
          tableId: next(TABLE),
          filter: [
            { field: next(STATE), comparison: "eq", values: [next(OPEN)] },
            {
              ...{ field: next(LINK), comparison: "ne" },
              values: [{ data: `start.entry.values.${next(LINK)}` }],
            },
          ],
          sort: [{ field: next(NAME), descending: true }],
        },
      ],
      [
        "change",
        "entry.change",
        {
          entries: "find.entries",
          values: [
            { field: next(STATE), value: next(OPEN) },
            {
              field: next(NAME),
              value: { text: `{{start.entry.values.${next(NAME)}}}!` },
            },
          ],
        },
      ],
      [
        "link",
        "entry.link",
        {
          ...{ entries: "find.entries", fieldId: next(LINK), mode: "remove" },
          targets: { data: "start.entry" },
        },
      ],
    );
  const carried = (known: (id: string) => string | undefined) =>
    withReferences(
      given((id) => id),
      {
        ...{ object: (_, id) => known(id), field: known, person: known },
        value: (value, { fieldId }) =>
          fieldId === STATE ? known(value as string) : value,
      },
    );

  it("are all replaced, or the workflow stays out", () => {
    const next = (id: string) => id.replace("0b6f5c1e", "ffffffff");
    expect(carried(next)).toEqual(given(next));
    for (const gone of [TABLE, STATE, LINK, NAME, OPEN]) {
      expect(
        carried((id) => (id === gone ? undefined : id)),
        gone,
      ).toBeNull();
    }
  });

  it("are missed where nothing tells what they are for", () => {
    const broken = given((id) => id);
    broken.steps[1]!.settings.filter = [{ field: 1, values: [OPEN] }];
    expect(
      withReferences(broken, {
        ...{ object: (_, id) => id, field: (id) => id, person: (id) => id },
        value: (value) => value,
      }),
    ).toBeNull();
  });
});
