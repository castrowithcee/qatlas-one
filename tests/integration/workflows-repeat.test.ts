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
import {
  changeWorkflow,
  deleteWorkflow,
  switchWorkflow,
  type WorkflowState,
} from "@/lib/workflows/operations";
import { repeatWorkflowRun } from "@/lib/workflows/runs";
import {
  actor,
  admin,
  ids,
  setRole,
  sql,
  team,
} from "./persoenlicher-bereich-daten";
import { disturb, eachOf, listOf } from "./workflows-run-area";
import {
  addTask,
  colleague,
  create,
  expectRuns,
  flow,
  limit,
  member,
  ordered,
  orders,
  project,
  publish,
  reset,
  setUpRuns,
  START,
  steps,
  tearDownRuns,
  work,
} from "./workflows-run-daten";

// Letting a failed run go on: from where, for whom, once, and when not.
vi.mock("@/lib/db", async () => import("./psql-db"));
vi.mock("@/lib/workflows/areas", async (original) =>
  (await import("./workflows-run-area")).withTestSteps(await original()),
);
vi.mock("@/lib/workflows/handlers", async (original) =>
  (await import("./workflows-run-area")).withTestHandlers(await original()),
);

beforeAll(setUpRuns);
afterEach(() => {
  delete disturb.accepts;
  delete disturb.after;
  limit(null);
  reset();
});
afterAll(tearDownRuns);

const runOf = ({ id }: WorkflowState) => {
  const [run = "", revision] = sql(
    `SELECT id || ' ' || revision FROM app.automation_run WHERE automation_id = '${id}' ORDER BY seq DESC LIMIT 1`,
  ).split(" ");
  return { run, revision: Number(revision) };
};
/** The answer to who lets the last run go on, as it is now. */
const repeat = async (of: WorkflowState, who = member, seen = runOf(of)) =>
  (await repeatWorkflowRun(who, project, of.id, seen.run, seen.revision))
    .status;
const current = (of: WorkflowState) =>
  Number(sql(`SELECT version FROM app.automation WHERE id = '${of.id}'`));

const LINE = flow(
  [
    START,
    create("one", "Eins"),
    ["check", "test.refuse", { two: "2" }],
    create("two", "Zwei"),
  ],
  "start > one",
  "one > check",
  "check > two",
);
const failing = async (who = member) => {
  const of = await publish(LINE, project, who);
  await addTask("Lauf");
  await work();
  expectRuns(of, "failed value_unavailable");
  return of;
};

describe("a failed run that goes on", () => {
  it("begins with the step that failed and keeps what was done", async () => {
    const of = await failing();
    expect(await repeat(of)).toBe("repeated");
    await work();
    // It still cannot be done.
    expectRuns(of, "failed value_unavailable");
    disturb.accepts = true;
    expect(await repeat(of)).toBe("repeated");
    expectRuns(of, "waiting");
    await work();
    expectRuns(of, "done");
    expect(ordered()).toEqual(["Eins", "Zwei"]);
    expect(steps(of)).toEqual([
      ...["start next done", "one next done"],
      ...["check next done", "two next done"],
    ]);
    expect(await repeat(of)).toBe("not_failed");
    expect(
      sql(
        `SELECT repeated_by = '${ids.member}' AND repeated_at > began_at FROM app.automation_run WHERE automation_id = '${of.id}'`,
      ),
    ).toBe("t");
  });

  it("goes again only through the passes that failed", async () => {
    const of = await publish(
      flow(
        [
          START,
          listOf("3"),
          eachOf("all.tasks"),
          ["more", "test.list", { size: "2" }],
          ["inner", "flow.each", { list: "more.tasks" }],
          ["check", "test.refuse", { two: "{{inner.item.title}}" }],
          create("in", "{{loop.item.title}}.{{inner.item.title}}"),
          create("mid", "nach {{loop.item.title}}"),
          create("last", "Ende"),
        ],
        "start > all",
        "all > loop",
        "loop.each > more",
        "more > inner",
        "inner.each > check",
        "check > in",
        "inner.done > mid",
        "loop.done > last",
      ),
    );
    await addTask("Lauf");
    await work();
    expectRuns(of, "failed value_unavailable");
    const before = ["1.1", "nach 1", "2.1", "nach 2", "3.1", "nach 3", "Ende"];
    expect(ordered()).toEqual(before);
    disturb.accepts = true;
    expect(await repeat(of)).toBe("repeated");
    await work();
    expectRuns(of, "done");
    expect(ordered()).toEqual([...before, "1.2", "2.2", "3.2"]);
    expect(steps(of).filter((step) => step.startsWith("last"))).toHaveLength(1);
  });

  it("goes again through a repetition of its own within the pass", async () => {
    limit({ steps: 100, passes: 1, runs: 100 });
    const of = await publish(
      flow(
        [
          START,
          listOf("2"),
          eachOf("all.tasks"),
          create("in", "{{loop.item.title}}"),
          create("last", "Ende"),
        ],
        "start > all",
        "all > loop",
        "loop.each > in",
        "loop.done > last",
      ),
    );
    await addTask("Lauf");
    await work();
    expectRuns(of, "failed too_many_passes");
    limit(null);
    expect(await repeat(of)).toBe("repeated");
    await work();
    expectRuns(of, "done");
    expect(ordered()).toEqual(["1", "2", "Ende"]);
  });

  it("goes on in the middle after it was ended as a whole", async () => {
    const LOOP = flow(
      [
        START,
        listOf("3"),
        eachOf("all.tasks"),
        create("in", "{{loop.item.title}}"),
        create("last", "Ende"),
      ],
      "start > all",
      "all > loop",
      "loop.each > in",
      "loop.done > last",
    );
    limit({ steps: 3, passes: 100, runs: 100 });
    const of = await publish(LOOP);
    await addTask("Lauf");
    await work();
    expectRuns(of, "failed too_many_steps");
    expect(ordered()).toEqual(["1"]);
    // The limit counts anew from there.
    expect(await repeat(of)).toBe("repeated");
    await work();
    expectRuns(of, "done");
    expect(ordered()).toEqual(["1", "2", "3", "Ende"]);
  });

  it("does so once for each failure, also when two ask at the same time", async () => {
    const of = await failing();
    const seen = runOf(of);
    const answers = await Promise.all([
      repeat(of, member, seen),
      repeat(of, colleague, seen),
    ]);
    expect(answers.sort()).toEqual(["repeated", "version_conflict"]);
    await work();
    // Failed again, which is another failure than the one they saw.
    expect(await repeat(of, member, seen)).toBe("version_conflict");
    expect(ordered()).toEqual(["Eins"]);
  });

  it("keeps its version and the account that it began with, whoever asks", async () => {
    const of = await failing();
    const changed = await changeWorkflow(colleague, project, of.id, {
      ...{ document: flow([START, create("one", "Neu")], "start > one") },
      version: current(of),
    });
    if (changed.status !== "changed") throw new Error(changed.status);
    await publish(LINE, project, colleague, changed.workflow);
    disturb.accepts = true;
    expect(await repeat(of, colleague)).toBe("repeated");
    await work();
    expectRuns(of, "done");
    expect(ordered()).toEqual(["Eins", "Zwei"]);
    expect(
      sql(
        `SELECT number || ' ' || (account_id = '${ids.member}') FROM app.automation_run WHERE automation_id = '${of.id}'`,
      ),
    ).toBe("1 true");
  });
});

describe("a run does not go on", () => {
  it("for who may not change workflows there, or finds none", async () => {
    const of = await failing();
    expect(await repeat(of, actor("admin"))).toBe("forbidden");
    expect(await repeat(of, actor("outsider"))).toBe("not_found");
    const token = randomUUID();
    admin(`INSERT INTO app.api_token (id, user_id, name, token_hash, prefix, can_automate)
      VALUES ('${token}', '${ids.member}', 'Ohne', '${token}', 'x', false);`);
    expect(await repeat(of, { ...member, tokenId: token })).toBe("forbidden");
    const other = await publish(LINE);
    expect(await repeat(other, member, runOf(of))).toBe("not_found");
    expectRuns(of, "failed value_unavailable");
  });

  it("while its workflow is off, in the trash or at rest", async () => {
    const of = await failing();
    const turn = (on: boolean) =>
      switchWorkflow(member, project, of.id, on, current(of));
    await turn(false);
    expect(await repeat(of)).toBe("paused");
    await turn(true);
    const archive = (at: string) =>
      admin(
        `UPDATE app.project SET archived_at = ${at} WHERE id = '${team.project}';`,
      );
    archive("now()");
    try {
      // Nobody may change anything there.
      expect(["at_rest", "forbidden"]).toContain(await repeat(of));
    } finally {
      archive("NULL");
    }
    await deleteWorkflow(member, project, of.id, current(of));
    expect(await repeat(of)).toBe("not_found");
  });

  it("when its account may not act any more, whoever it acts for by now", async () => {
    const of = await failing();
    await switchWorkflow(colleague, project, of.id, true, current(of));
    setRole("member", "project_editor", team.project);
    try {
      expect(await repeat(of, colleague)).toBe("access_lost");
    } finally {
      setRole("member", "project_manager", team.project);
    }
    // Without the right at the target it only fails again.
    setRole("member", "project_viewer", orders);
    try {
      disturb.accepts = true;
      expect(await repeat(of, colleague)).toBe("repeated");
      await work();
      expectRuns(of, "failed project_unavailable");
    } finally {
      setRole("member", "project_manager", orders);
    }
  });

  it("when nothing tells from where", async () => {
    const of = await publish(LINE);
    admin(`INSERT INTO app.automation_run (automation_id, workspace_id, object_type, object_id, occasion, happened_at, status, reason, finished_at)
      SELECT id, workspace_id, 'task', '${team.task}', 'event:${randomUUID()}', now(), 'failed', 'error', now() FROM app.automation WHERE id = '${of.id}';`);
    expect(await repeat(of)).toBe("not_repeatable");
  });
});
