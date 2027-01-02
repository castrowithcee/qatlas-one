import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Reference } from "@/lib/workflows/handler";
import { createWorkflow, type WorkflowPlace } from "@/lib/workflows/operations";
import type { Workflow } from "@/lib/workflows/schema";
import { testWorkflow } from "@/lib/workflows/test-run";
import {
  actor,
  admin,
  ids,
  role,
  setRole,
  sql,
  team,
  ws,
} from "./persoenlicher-bereich-daten";
import { databaseSession, psqlSession } from "./stack";
import { eachOf, listOf } from "./workflows-run-area";
import {
  addTask,
  addWebhook,
  addWine,
  base,
  colleague,
  create,
  flow,
  limit,
  member,
  orders,
  project,
  setUpRuns,
  START,
  tearDownRuns,
  wines,
  work,
} from "./workflows-run-daten";
import { checksums } from "./workspace-reste";

// A test tells what a workflow would do and leaves nothing.
vi.mock("@/lib/db", async () => import("./psql-db"));
vi.mock("@/lib/workflows/areas", async (original) =>
  (await import("./workflows-run-area")).withTestSteps(await original()),
);
vi.mock("@/lib/workflows/handlers", async (original) =>
  (await import("./workflows-run-area")).withTestHandlers(await original()),
);

beforeAll(setUpRuns);
afterAll(async () => {
  limit(null);
  await tearDownRuns();
});

/** A draft, tested with the object. */
async function test(
  document: Workflow,
  about: Reference,
  {
    place = project,
    who = member,
  }: { place?: WorkflowPlace; who?: typeof member } = {},
) {
  const made = await createWorkflow(member, place, { document });
  if (made.status !== "created") throw new Error(JSON.stringify(made));
  return testWorkflow(who, place, made.workflow.id, about);
}
async function tested(...args: Parameters<typeof test>) {
  const result = await test(...args);
  if (result.status !== "tested") throw new Error(JSON.stringify(result));
  return result;
}
type Tested = Awaited<ReturnType<typeof tested>>;
const way = ({ steps }: Tested) =>
  steps.map(({ stepId, pass, outlet, status, reason }) =>
    [[stepId, ...pass].join("/"), outlet, status, reason]
      .filter(Boolean)
      .join(" "),
  );
const task = (id: string) => ({ type: "task", id });

/** Everything that a run could leave: every table, what waits for the worker and the numbers of tasks. */
const everything = () => ({
  ...checksums(randomUUID(), ws.own, Object.values(ids)),
  jobs: sql(
    `SELECT count(*) FROM app.job WHERE payload::text ~ '${[...Object.values(ids), ws.own].join("|")}'`,
  ),
  numbers: sql(
    `SELECT string_agg(sequencename || ' ' || COALESCE(last_value, 0), ',' ORDER BY sequencename) FROM pg_sequences
      WHERE sequencename IN (${[team.project, orders].map((id) => `'task_number_${id.replaceAll("-", "")}'`).join(",")})`,
  ),
});

/** Each kind of step that there is, one after the other. */
const ALL = (hook: string) =>
  flow(
    [
      START,
      [
        "if",
        "flow.if",
        {
          match: "all",
          conditions: [
            {
              ...{ data: "start.task.title", comparison: "contains" },
              values: ["lauf"],
            },
          ],
        },
      ],
      [
        "switch",
        "flow.switch",
        {
          data: "start.task.priority",
          cases: [{ outlet: "none", values: ["none"] }],
        },
      ],
      create("new", "Folge von {{start.task.title}}", team.project),
      [
        "set",
        "task.set_field",
        { task: "start.task", field: "priority", value: "high" },
      ],
      [
        "give",
        "task.set_field",
        { task: "new.task", field: "assignee", value: ids.colleague },
      ],
      ["tell", "notification.send", { to: ids.colleague, about: "new.task" }],
      ["call", "webhook.call", { webhookId: hook, about: "new.task" }],
      ["wait", "flow.wait", { time: { amount: 2, unit: "days" } }],
      listOf("2"),
      eachOf("all.tasks"),
      create("in", "{{loop.item.title}}"),
    ],
    "start > if",
    "if.met > switch",
    "switch.none > new",
    "new > set",
    "set > give",
    "give > tell",
    "tell > call",
    "call > wait",
    "wait > all",
    "all > loop",
    "loop.each > in",
  );

describe("a test", () => {
  it("tells every step and leaves nothing of it", async () => {
    const id = await addTask("Lauf");
    const document = ALL(addWebhook());
    const made = await createWorkflow(member, project, { document });
    if (made.status !== "created") throw new Error(JSON.stringify(made));
    await work();
    const listener = databaseSession();
    try {
      await listener.run(
        ["access", "chat", "pages", "streams", "task_descriptions"]
          .map((channel) => `LISTEN buketz_${channel};`)
          .join("\n"),
      );
      const before = everything();
      const result = await testWorkflow(
        member,
        project,
        made.workflow.id,
        task(id),
      );
      if (result.status !== "tested") throw new Error(JSON.stringify(result));
      expect(everything()).toEqual(before);
      expect(await listener.run("SELECT 1;")).not.toContain("notification");

      expect(result).toMatchObject({
        ...{ outcome: "done", reason: null, stop: null, source: "draft" },
      });
      expect(way(result)).toEqual([
        ...["start next done", "if met done", "switch none done"],
        ...["new next done", "set next done", "give next done"],
        ...["tell next done", "call next done", "wait next done"],
        ...["all next done", "loop done done", "in/1 next done"],
        "in/2 next done",
      ]);
      const at = (stepId: string) =>
        result.steps.find((step) => step.stepId === stepId)!;
      expect(at("start").data.task).toMatchObject({
        ...{ type: "task", state: "visible", id, title: "Lauf" },
      });
      expect(at("if").values).toEqual([
        { data: "start.task.title", value: "Lauf", text: "Lauf" },
      ]);
      expect(at("new")).toMatchObject({
        texts: { title: "Folge von Lauf" },
        // It was never there, so nothing leads to it.
        data: {
          task: {
            ...{ type: "task", state: "new", id: null },
            title: "Folge von Lauf",
          },
        },
      });
      expect(at("new").data.task).not.toHaveProperty("shortId");
      expect(at("tell").uses.about).toMatchObject({ state: "new" });
      const wakesAt = Date.parse(at("wait").wakesAt!);
      expect(wakesAt - Date.now()).toBeGreaterThan(46 * 3_600_000);
      expect(at("loop").passCount).toBe(2);
      expect(at("all").data.tasks).toMatchObject({
        ...{ count: 2, items: [{ title: "1" }, { title: "2" }] },
      });
    } finally {
      await listener.end();
    }
  });

  it("would be noticed if it left something", async () => {
    const before = everything();
    await addTask("Bleibt");
    const after = everything();
    const changed = Object.keys(after).filter(
      (name) =>
        after[name as keyof typeof after] !==
        before[name as keyof typeof before],
    );
    for (const name of ["task", "task_number", "change", "numbers"]) {
      expect(changed).toContain(name);
    }
  });

  it("changes as little in a base, and goes another way for another entry", async () => {
    const few = await addWine({ [wines.name]: "Riesling", [wines.stock]: 5 });
    const many = await addWine({ [wines.name]: "Merlot", [wines.stock]: 50 });
    const document = flow(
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
            ],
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
        create("order", "{{start.entry.name}}"),
      ],
      "start > low",
      "low.met > mark",
      "low.otherwise > order",
    );
    const made = await createWorkflow(member, base, { document });
    if (made.status !== "created") throw new Error(JSON.stringify(made));
    await work();
    const before = everything();
    const ways = [];
    for (const id of [few, many]) {
      const result = await testWorkflow(member, base, made.workflow.id, {
        ...{ type: "entry", id },
      });
      if (result.status !== "tested") throw new Error(JSON.stringify(result));
      ways.push(way(result).slice(1));
    }
    expect(everything()).toEqual(before);
    expect(ways).toEqual([
      ["low met done", "mark next done"],
      ["low otherwise done", "order next done"],
    ]);
  });

  it("can be kept by nobody", () => {
    const made = sql(
      `INSERT INTO app.automation (workspace_id, place_id, account_id, draft, paused_at, pause_reason)
       VALUES ('${ws.own}', '${team.project}', '${ids.member}', '{"version": 1, "steps": [], "connections": []}', now(), 'manual') RETURNING id`,
    ).split("\n")[0]!;
    const out = psqlSession(
      "buketz_app",
      `BEGIN;
SELECT set_config('buketz.acting_account', '${ids.member}', true) \\g /dev/null
SELECT app.begin_automation_test('${made}', 'start', 'task', '${team.task}') \\g /dev/null
COMMIT;`,
    );
    expect(out).toContain("leaves nothing behind");
    expect(
      sql(
        `SELECT count(*) FROM app.automation_run WHERE automation_id = '${made}'`,
      ),
    ).toBe("0");
  });

  it("fails as a run would, and goes on after a pass that failed", async () => {
    const id = await addTask("Fehler");
    const result = await tested(
      flow(
        [
          START,
          listOf("3"),
          eachOf("all.tasks"),
          ["check", "test.refuse", { two: "{{loop.item.title}}" }],
          create("in", "{{loop.item.title}}"),
        ],
        "start > all",
        "all > loop",
        "loop.each > check",
        "check > in",
      ),
      task(id),
    );
    expect(result).toMatchObject({
      ...{ outcome: "failed", reason: "value_unavailable" },
    });
    expect(way(result).slice(3)).toEqual([
      ...["check/1 next done", "in/1 next done"],
      "check/2 failed value_unavailable",
      ...["check/3 next done", "in/3 next done"],
    ]);
    expect(
      result.steps.find(({ status }) => status === "failed")!.texts,
    ).toEqual({ two: "2" });
  });
});

describe("who tests", () => {
  const ONE = flow([START, create("one", "Eins")], "start > one");

  it("learns nothing of an object that it cannot read, not even whether it is there", async () => {
    const hidden = randomUUID();
    const secret = randomUUID();
    admin(`INSERT INTO app.project (id, workspace_id, name) VALUES ('${hidden}', '${ws.own}', 'Verborgen');
WITH t AS (INSERT INTO app.task_project (task_id, project_id, workspace_id) VALUES ('${secret}', '${hidden}', '${ws.own}') RETURNING task_id)
INSERT INTO app.task (id, workspace_id, title, status_id)
  SELECT task_id, '${ws.own}', 'Geheim', (SELECT id FROM app.task_status WHERE workspace_id = '${ws.own}' LIMIT 1) FROM t;`);
    const answers = [];
    for (const id of [secret, randomUUID()]) {
      answers.push(await tested(ONE, task(id)));
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(way(answers[0]!)).toEqual(["start failed task_unavailable"]);
  });

  it("needs what changing needs and is held to its own rights", async () => {
    const id = await addTask("Rechte");
    const about = task(id);
    expect(await test(ONE, about, { who: actor("admin") })).toEqual({
      status: "forbidden",
    });
    expect(await test(ONE, about, { who: actor("outsider") })).toEqual({
      status: "not_found",
    });
    const tokens = { without: randomUUID(), narrow: randomUUID() };
    admin(`INSERT INTO app.api_token (id, user_id, name, token_hash, prefix, can_automate, workspace_ids, project_ids) VALUES
      ('${tokens.without}', '${ids.member}', 'Ohne', '${tokens.without}', 'x', false, NULL, NULL),
      ('${tokens.narrow}', '${ids.member}', 'Eng', '${tokens.narrow}', 'x', true, '{}', '{${team.project}}');`);
    const through = (tokenId: string) => ({ who: { ...member, tokenId } });
    expect(await test(ONE, about, through(tokens.without))).toEqual({
      status: "forbidden",
    });
    // The other project is out of its reach, the one of the workflow is not.
    expect(await test(ONE, about, through(tokens.narrow))).toMatchObject({
      ...{ status: "unusable", stepId: "one" },
    });
    const here = flow([START, create("one", "x", team.project)], "start > one");
    expect(await test(here, about, through(tokens.narrow))).toMatchObject({
      outcome: "done",
    });
    setRole("colleague", "project_viewer", orders);
    try {
      expect(await test(ONE, about, { who: colleague })).toMatchObject({
        ...{ status: "unusable", stepId: "one" },
      });
    } finally {
      admin(
        `UPDATE app.place_member SET role_id = ${role("project_manager")} WHERE place_id = '${orders}' AND user_id = '${ids.colleague}';`,
      );
    }
  });

  it("is told what is missing, and which object the trigger needs", async () => {
    const id = await addTask("Angaben");
    expect(await test(flow([START]), task(id))).toMatchObject({
      ...{ status: "incomplete", findings: [{ code: "no_action" }] },
    });
    expect(await test(ONE, { type: "entry", id })).toEqual({
      ...{ status: "unfit_object", wanted: "task" },
    });
  });
});

describe("the limits of a test", () => {
  const LOOPS = ["a", "b", "c", "d", "e"];
  /** Three passes in each, one within the other. */
  const deep = flow(
    [
      START,
      listOf("3"),
      ...LOOPS.map(
        (id): [string, string, { list: string }] =>
          [...[id, "flow.each"], { list: "all.tasks" }] as [
            string,
            string,
            { list: string },
          ],
      ),
      ["in", "test.refuse", { two: "x" }],
    ],
    "start > all",
    "all > a",
    ...LOOPS.map((id, at) => `${id}.each > ${LOOPS[at + 1] ?? "in"}`),
  );

  it("are those of the instance, and its own end it early", async () => {
    const id = await addTask("Grenzen");
    const stopped = await tested(deep, task(id));
    expect(stopped.outcome).toBe("stopped");
    expect(["too_many_steps", "too_long"]).toContain(stopped.stop);
    expect(stopped.steps.length).toBeLessThanOrEqual(200);
    expect(stopped.steps[2]).toMatchObject({ stepId: "a", status: "stopped" });

    limit({ steps: 4, passes: 1000, runs: 100 });
    const failed = await tested(deep, task(id));
    expect(failed).toMatchObject({
      ...{ outcome: "failed", reason: "too_many_steps", stop: null },
    });
    limit({ steps: 100, passes: 2, runs: 100 });
    expect(await tested(deep, task(id))).toMatchObject({
      ...{ outcome: "failed", reason: "too_many_passes" },
    });
    limit(null);
  });

  it("do not let it wait long for somebody who changes the same", async () => {
    const id = await addTask("Gehalten");
    const holder = databaseSession();
    try {
      await holder.run(
        `BEGIN; SELECT id FROM app.task WHERE id = '${id}' FOR UPDATE;`,
      );
      const result = await tested(
        flow(
          [
            START,
            [
              "set",
              "task.set_field",
              { task: "start.task", field: "priority", value: "high" },
            ],
          ],
          "start > set",
        ),
        task(id),
      );
      expect(result).toMatchObject({ outcome: "stopped", stop: "too_long" });
      expect(way(result)).toEqual(["start next done"]);
    } finally {
      await holder.run("ROLLBACK;");
      await holder.end();
    }
  });
});
