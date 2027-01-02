import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { createBaseEntry, getBaseEntry } from "@/lib/bases";
import { admin, ids, sql, team, ws } from "./persoenlicher-bereich-daten";
import {
  addTask,
  base,
  create,
  expectRuns,
  flow,
  member,
  ordered,
  orders,
  publish,
  reset,
  setUpRuns,
  START,
  steps,
  tearDownRuns,
  wines,
  work,
} from "./workflows-run-daten";

// How a run goes through its workflow: conditions, cases and the data of earlier steps.
vi.mock("@/lib/db", async () => import("./psql-db"));

beforeAll(setUpRuns);
afterEach(reset);
afterAll(tearDownRuns);

const addWine = async (values: Record<string, unknown>) => {
  const made = await createBaseEntry(member, team.base, wines.id, {
    values: values as never,
  });
  if (made.status !== "created") throw new Error(JSON.stringify(made));
  return made.entry.id;
};
describe("the way of a run", () => {
  it("follows conditions, adds a task, tells of it and sets fields, all from data of earlier steps", async () => {
    const of = await publish(
      flow(
        [
          ["start", "entry.created", { tableId: wines.id }],
          [
            "low",
            "flow.if",
            {
              match: "all",
              conditions: [
                {
                  ...{ data: `start.entry.values.${wines.stock}` },
                  ...{ comparison: "lt", values: [12] },
                },
                {
                  ...{ data: `start.entry.values.${wines.state}` },
                  ...{ comparison: "ne", values: [wines.low] },
                },
              ],
            },
          ],
          create(
            "order",
            `{{start.entry.name}}: noch {{start.entry.values.${wines.stock}}}, {{start.entry.values.${wines.due}}}`,
          ),
          [
            "give",
            "task.set_field",
            {
              ...{ task: "order.task", field: "assignee" },
              value: { data: `start.entry.values.${wines.person}` },
            },
          ],
          [
            "tell",
            "notification.send",
            {
              to: { data: `start.entry.values.${wines.person}` },
              about: "order.task",
            },
          ],
          [
            "mark",
            "entry.set_field",
            {
              ...{ entry: "start.entry", fieldId: wines.state },
              value: wines.low,
            },
          ],
          [
            "good",
            "entry.set_field",
            {
              ...{ entry: "start.entry", fieldId: wines.state },
              value: wines.good,
            },
          ],
        ],
        "start > low",
        "low.met > order",
        "order > give",
        "give > tell",
        "tell > mark",
        "low.otherwise > good",
      ),
      base,
    );
    const few = await addWine({
      ...{ [wines.name]: "Riesling", [wines.stock]: 5 },
      ...{ [wines.due]: "2027-03-01", [wines.person]: ids.member },
    });
    await work();
    const many = await addWine({ [wines.name]: "Merlot", [wines.stock]: 40 });
    // Empty is not less than twelve.
    await addWine({ [wines.name]: "Leer" });
    await work();

    expectRuns(of, "done", "done", "done");
    expect(steps(of)).toEqual([
      ...["start next done", "low met done", "order next done"],
      ...["give next done", "tell next done", "mark next done"],
      ...["start next done", "low otherwise done", "good next done"],
      ...["start next done", "low otherwise done", "good next done"],
    ]);
    expect(ordered()).toEqual(["Riesling: noch 5, 01.03.2027"]);
    expect(
      sql(
        `SELECT t.assignee_id FROM app.task t WHERE t.title LIKE 'Riesling%' AND t.workspace_id = '${ws.own}'`,
      ),
    ).toBe(ids.member);
    for (const [entry, state] of [
      [few, wines.low],
      [many, wines.good],
    ] as const) {
      const read = await getBaseEntry(member, team.base, wines.id, entry);
      expect(read!.values[wines.state]).toBe(state);
    }
    // No copy of what the entry holds, apart from the day.
    expect(
      sql(
        `SELECT string_agg(s.data::text, '') FROM app.automation_run_step s JOIN app.automation_run w ON w.id = s.run_id
          WHERE w.automation_id = '${of.id}'`,
      ),
    ).not.toContain("Riesling");
  });

  it("tells an account and calls a webhook about what an earlier step brought", async () => {
    const hook = randomUUID();
    admin(`INSERT INTO app.webhook (id, workspace_id, project_id, account_id, url, secret, events)
      VALUES ('${hook}', '${ws.own}', '${team.project}', '${ids.member}', 'https://example.test/', '${hook}', '{task.created}');`);
    const of = await publish(
      flow(
        [
          START,
          create("new", "Folge"),
          ["tell", "notification.send", { to: ids.member, about: "new.task" }],
          ["call", "webhook.call", { webhookId: hook, about: "new.task" }],
          [
            "nobody",
            "notification.send",
            { to: { data: "start.task.assignee" }, about: "new.task" },
          ],
        ],
        "start > new",
        "new > tell",
        "tell > call",
        "call > nobody",
      ),
    );
    await addTask("Lauf");
    await work();
    expectRuns(of, "done");
    expect(steps(of).at(-1)).toBe("nobody next done no_recipient");
    const task = sql(
      `SELECT t.id FROM app.task t JOIN app.task_project tp ON tp.task_id = t.id WHERE tp.project_id = '${orders}'`,
    );
    expect(
      sql(
        `SELECT event || ' ' || (payload::text LIKE '%${task}%') FROM app.webhook_delivery
          WHERE webhook_id = '${hook}' AND event = 'automation.triggered'`,
      ),
    ).toBe("automation.triggered true");
    expect(
      sql(
        `SELECT count(*) FROM app.job WHERE type LIKE 'notif%' AND payload::text LIKE '%${task}%' AND payload::text LIKE '%${ids.member}%'`,
      ),
    ).not.toBe("0");
  });

  it("takes the first case that fits", async () => {
    const of = await publish(
      flow(
        [
          START,
          [
            "which",
            "flow.switch",
            {
              data: "start.task.priority",
              cases: [
                { outlet: "much", values: ["high", "urgent"] },
                { outlet: "none", values: ["none"] },
              ],
            },
          ],
          create("a", "Eilig"),
          create("b", "Ohne"),
          create("c", "Sonst"),
        ],
        "start > which",
        "which.much > a",
        "which.none > b",
        "which.otherwise > c",
      ),
    );
    for (const priority of ["urgent", "none", "low"]) {
      await addTask("Fall", { priority });
    }
    await work();
    expectRuns(of, "done", "done", "done");
    expect(ordered()).toEqual(["Eilig", "Ohne", "Sonst"]);
  });
});
