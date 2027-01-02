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
  deleteWorkflow,
  switchWorkflow,
  changeWorkflow,
  type WorkflowState,
} from "@/lib/workflows/operations";
import {
  acting,
  admin,
  ids,
  setRole,
  sql,
  team,
} from "./persoenlicher-bereich-daten";
import {
  addTask,
  agent,
  colleague,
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
  START,
  steps,
  tearDownRuns,
  wake,
  work,
} from "./workflows-run-daten";

// What ends a run before its last step, whom it acts for, and who sees what it did.
vi.mock("@/lib/db", async () => import("./psql-db"));

beforeAll(setUpRuns);
afterEach(reset);
afterAll(tearDownRuns);

/** Waits between its first and its second task. */
const paused = (first = "Vor", second = "Nach") =>
  flow(
    [
      START,
      create("one", first),
      ["wait", "flow.wait", { time: { amount: 1, unit: "hours" } }],
      create("two", second),
    ],
    "start > one",
    "one > wait",
    "wait > two",
  );
/** One that has begun and sleeps. */
async function sleeping(who = member): Promise<WorkflowState> {
  const of = await publish(paused(), project, who);
  await addTask("Lauf");
  await work();
  expectRuns(of, "waiting");
  return of;
}
const current = (of: WorkflowState): WorkflowState => ({
  ...of,
  version: Number(
    sql(`SELECT version FROM app.automation WHERE id = '${of.id}'`),
  ),
});

describe("a run that has begun", () => {
  it("ends before its next step once its workflow is off or in the trash", async () => {
    const off = await sleeping();
    await switchWorkflow(member, project, off.id, false, current(off).version);
    expectRuns(off, "canceled paused");
    expect(steps(off).at(-1)).toBe("wait canceled");
    reset();

    const gone = await sleeping();
    await deleteWorkflow(member, project, gone.id, current(gone).version);
    expect(
      sql(
        `SELECT status FROM app.automation_run WHERE automation_id = '${gone.id}'`,
      ),
    ).toBe("canceled");
    expect(ordered()).toEqual(["Vor"]);
  });

  it("ends when its project is archived", async () => {
    const of = await sleeping();
    const archive = (at: string) =>
      admin(
        `UPDATE app.project SET archived_at = ${at} WHERE id = '${team.project}';`,
      );
    archive("now()");
    try {
      wake(of);
      await work();
      expect(runs(of)[0]).toMatch(/^canceled /);
      expect(ordered()).toEqual(["Vor"]);
    } finally {
      archive("NULL");
    }
  });

  it("goes on as it began after a new version, for whom it began", async () => {
    const of = await sleeping();
    await addTask("Noch nicht begonnen");
    const changed = await changeWorkflow(colleague, project, of.id, {
      document: paused("Neu vor", "Neu nach"),
      version: current(of).version,
    });
    if (changed.status !== "changed") throw new Error(changed.status);
    await publish(paused(), project, colleague, changed.workflow);
    expectRuns(of, "waiting", "canceled changed");

    await addTask("Nach der neuen Fassung");
    await work();
    wake(of);
    await work();
    expectRuns(of, "done", "canceled changed", "done");
    expect(ordered()).toEqual(["Vor", "Neu vor", "Nach", "Neu nach"]);
    expect(
      sql(
        `SELECT string_agg(number || ' ' || (account_id = '${ids.member}'), ',' ORDER BY seq) FROM app.automation_run
          WHERE automation_id = '${of.id}' AND number IS NOT NULL`,
      ),
    ).toBe("1 true,2 false");
  });

  it("does nothing that its account may not do any more", async () => {
    const of = await sleeping();
    // Where it adds the task, not where the workflow is: only this run fails.
    setRole("member", "project_viewer", orders);
    try {
      wake(of);
      await work();
      expectRuns(of, "failed project_unavailable");
      expect(
        sql(
          `SELECT paused_at IS NULL FROM app.automation WHERE id = '${of.id}'`,
        ),
      ).toBe("t");
    } finally {
      setRole("member", "project_manager", orders);
    }
    reset();

    const halted = await sleeping();
    setRole("member", "project_editor", team.project);
    try {
      wake(halted);
      await work();
      expectRuns(halted, "canceled access_lost");
      expect(
        sql(
          `SELECT pause_reason FROM app.automation WHERE id = '${halted.id}'`,
        ),
      ).toBe("access_lost");
      expect(ordered()).toEqual(["Vor"]);
    } finally {
      setRole("member", "project_manager", team.project);
    }
  });

  it("reaches no further than the token that published it", async () => {
    const of = await sleeping(agent);
    // No token changes what it covers, so this stands for one that never covered the other project.
    const narrow = (workspaces: string, places: string) =>
      admin(
        `SET session_replication_role = replica;
         UPDATE app.api_token SET workspace_ids = ${workspaces}, project_ids = ${places} WHERE id = '${agent.tokenId}';`,
      );
    narrow(`'{}'`, `'{${team.project}}'`);
    try {
      wake(of);
      await work();
      expectRuns(of, "failed project_unavailable");
    } finally {
      narrow("NULL", "NULL");
    }
  });

  it("sets off nothing by what it does, also after it has waited", async () => {
    const of = await publish(
      flow(
        [
          START,
          ["wait", "flow.wait", { time: { amount: 1, unit: "hours" } }],
          create("one", "Kette", team.project),
        ],
        "start > wait",
        "wait > one",
      ),
    );
    await addTask("Lauf");
    await work();
    wake(of);
    await work();
    expectRuns(of, "done");
  });
});

describe("the log", () => {
  it("is seen by those who manage the place and written by nobody else", async () => {
    const of = await sleeping();
    const count = `SELECT count(*) FROM app.automation_run_step s JOIN app.automation_run w ON w.id = s.run_id WHERE w.automation_id = '${of.id}';`;
    expect(acting("member", count)).toBe("3");
    for (const who of ["friend", "guest", "outsider", "admin"] as const) {
      expect(acting(who, count), who).toBe("0");
    }
    for (const statement of [
      `DELETE FROM app.automation_run_step`,
      `UPDATE app.automation_run_step SET status = 'done'`,
      `SELECT app.note_automation_step((SELECT id FROM app.automation_run WHERE automation_id = '${of.id}'), '{"status": "done"}')`,
      `SELECT app.next_automation_run(1)`,
    ]) {
      expect(acting("member", `${statement};`), statement).toContain("ERROR");
    }
  });
});
