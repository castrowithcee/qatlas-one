import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ruleOfWorkflow, workflowOfRule } from "@/lib/automations/as-workflow";
import {
  createWorkflow,
  publishWorkflow,
  switchWorkflow,
  type WorkflowPlace,
} from "@/lib/workflows/operations";
import type { Workflow } from "@/lib/workflows/schema";
import { ids, setRole, sql, team } from "./persoenlicher-bereich-daten";
import { BASE_RULES, PROJECT_RULES } from "./rule-samples";
import {
  agent,
  base,
  colleague,
  create,
  flow,
  member,
  orders,
  project,
  publish,
  setUpFlows,
  START,
  tearDownFlows,
  wines,
} from "./workflows-run-daten";

// What publishing says of steps that are complete but name what is not there or what nobody who publishes may use.
vi.mock("@/lib/db", async () => import("./psql-db"));

beforeAll(setUpFlows);
afterAll(tearDownFlows);

const ENTRY: [string, string, object] = [
  "start",
  "entry.created",
  { tableId: wines.id },
];
/** The step at which publishing fails and why, or that it worked. */
async function told(
  document: Workflow,
  place: WorkflowPlace = project,
  who = member,
): Promise<string> {
  const made = await createWorkflow(who, place, { document });
  if (made.status !== "created") throw new Error(JSON.stringify(made));
  const { id, version } = made.workflow;
  const done = await publishWorkflow(who, place, id, version);
  return done.status === "unusable"
    ? `${done.stepId}: ${done.message}`
    : done.status;
}
/** One step after a trigger and one that is fine, so that its place in the list says nothing. */
const after = (
  trigger: Parameters<typeof flow>[0][number],
  ...[type, settings]: [string, object]
) =>
  flow(
    [trigger, create("fine", "x"), ["last", type, { ...settings }]],
    `${trigger[0]} > fine`,
    "fine > last",
  );

describe("publishing", () => {
  it("takes steps that reach what their predecessors brought", async () => {
    expect(
      await told(
        after(START, "task.set_field", {
          ...{ task: "fine.task", field: "priority", value: "high" },
        }),
      ),
    ).toBe("published");
    expect(
      await told(
        after(ENTRY as never, "entry.set_field", {
          ...{ entry: "start.entry", fieldId: wines.stock },
          value: { data: `start.entry.values.${wines.stock}` },
        }),
        base,
      ),
    ).toBe("published");
  });

  it("tells at the step what it names in vain", async () => {
    const unknown = randomUUID();
    for (const [type, settings] of [
      ["task.create", { projectId: unknown, title: "x" }],
      [
        "task.create",
        { projectId: orders, title: `{{start.task.customFields.${unknown}}}` },
      ],
      [
        "task.set_field",
        { task: "start.task", field: "status", value: unknown },
      ],
      [
        "task.set_field",
        { task: "start.task", field: `customFields.${unknown}`, value: 1 },
      ],
      [
        "task.set_field",
        {
          task: "fine.task",
          field: `customFields.${unknown}`,
          value: { data: "start.task.title" },
        },
      ],
      ["notification.send", { to: unknown, about: "start.task" }],
      ["notification.send", { to: ids.guest, about: "fine.task" }],
      ["webhook.call", { webhookId: unknown, about: "start.task" }],
      ["flow.wait", { time: { data: `start.task.customFields.${unknown}` } }],
      [
        "flow.switch",
        {
          data: "start.task.status",
          cases: [{ outlet: "a", values: [unknown] }],
        },
      ],
      [
        "flow.if",
        {
          match: "all",
          conditions: [
            { data: "start.task.type", comparison: "eq", values: [unknown] },
          ],
        },
      ],
    ] as const) {
      expect(await told(after(START, type, settings)), type).toMatch(
        /^last: ./,
      );
    }
  });

  it("knows the fields of the table and what each can be compared with", async () => {
    const at = (field: string) => `start.entry.values.${field}`;
    const only = (data: string, comparison: string, ...values: unknown[]) => ({
      match: "all",
      conditions: [{ data, comparison, values }],
    });
    for (const [type, settings] of [
      ["flow.if", only(at(randomUUID()), "eq", 1)],
      ["flow.if", only(at(wines.stock), "contains", "1")],
      ["flow.if", only(at(wines.state), "lt", wines.low)],
      ["flow.if", only(at(wines.state), "eq", randomUUID())],
      [
        "flow.if",
        only(at(wines.stock), "contains", { data: "start.entry.name" }),
      ],
      ["flow.wait", { time: { data: at(wines.stock) } }],
      [
        "notification.send",
        { to: { data: at(wines.name) }, about: "start.entry" },
      ],
      [
        "entry.set_field",
        { entry: "start.entry", fieldId: wines.stock, value: "viel" },
      ],
      [
        "entry.set_field",
        { entry: "start.entry", fieldId: randomUUID(), value: 1 },
      ],
    ] as const) {
      const document = after(ENTRY as never, type, settings);
      expect(await told(document, base), JSON.stringify(settings)).toMatch(
        /^last: ./,
      );
    }
    expect(
      await told(
        after(
          ENTRY as never,
          "flow.if",
          only(at(wines.state), "ne", wines.low),
        ),
        base,
      ),
    ).toBe("published");
  });

  it("goes by the rights of whoever publishes, also when it is switched on again", async () => {
    const document = after(START, "task.create", {
      ...{ projectId: orders, title: "x" },
    });
    const made = await publish(document);
    const off = await switchWorkflow(
      member,
      project,
      made.id,
      false,
      made.version,
    );
    if (off.status !== "changed") throw new Error(off.status);
    setRole("colleague", "project_viewer", orders);
    try {
      expect(await told(document, project, colleague)).toMatch(/^fine: ./);
      expect(
        await switchWorkflow(
          colleague,
          project,
          made.id,
          true,
          off.workflow.version,
        ),
      ).toMatchObject({ status: "unusable", stepId: "fine" });
    } finally {
      setRole("colleague", "project_manager", orders);
    }
    expect(await told(document, project, agent)).toBe("published");
    expect(
      sql(
        `SELECT count(*) FROM app.automation WHERE place_id = '${team.project}' AND published IS NOT NULL AND paused_at IS NULL`,
      ),
    ).not.toBe("0");
  });
});

it("the database knows the same workflows as rules", () => {
  // What sets them off does not matter here beyond a task or an entry.
  const all = [PROJECT_RULES, BASE_RULES].flatMap((rules) => {
    const byAction = new Map(
      rules.map((rule) => [JSON.stringify(rule.action), rule]),
    );
    return [...byAction.values()].map((rule) => workflowOfRule(rule));
  });
  const variants = all.flatMap((one) => {
    const [trigger, action] = one.steps as [
      Workflow["steps"][number],
      Workflow["steps"][number],
    ];
    /** With another value for a setting that it has. */
    const changed = (settings: object, type = action.type) => ({
      ...one,
      steps: [
        trigger,
        {
          ...action,
          type,
          settings: {
            ...action.settings,
            ...Object.fromEntries(
              Object.entries(settings).filter(
                ([name]) => name in action.settings,
              ),
            ),
          },
        },
      ],
    });
    return [
      one,
      { ...one, steps: [trigger], connections: [] },
      { ...one, steps: [trigger, action, { ...action, id: "more" }] },
      changed({ title: "{Name}" }),
      changed({ title: "{{ trigger.day }} – {{trigger.task.title}}" }),
      changed({ title: "{{trigger.task.priority}}" }),
      changed({ value: { data: "trigger.day" } }),
      changed({ to: { data: "trigger.task.agent" } }),
      changed({ about: "other.task" }),
      changed({}, "flow.wait"),
      ...(action.type === "task.create"
        ? [
            {
              ...one,
              steps: [
                trigger,
                {
                  ...action,
                  settings: { ...action.settings, description: "x" },
                },
              ],
            },
          ]
        : []),
    ];
  }) as Workflow[];
  const known = sql(
    `SELECT COALESCE(app.rule_action(v.document), 'null') FROM jsonb_array_elements('${JSON.stringify(variants).replaceAll("'", "''")}') WITH ORDINALITY v (document, n) ORDER BY v.n`,
  ).split("\n");
  expect(known.map((action) => JSON.parse(action) as unknown)).toEqual(
    variants.map((one) => ruleOfWorkflow(one)?.action ?? null),
  );
});
