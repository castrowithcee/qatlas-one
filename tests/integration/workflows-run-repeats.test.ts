import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { sql } from "./persoenlicher-bereich-daten";
import { eachOf, listOf } from "./workflows-run-area";
import {
  addTask,
  create,
  expectRuns,
  flow,
  limit,
  ordered,
  publish,
  reset,
  setUpRuns,
  START,
  steps,
  tearDownRuns,
  work,
} from "./workflows-run-daten";

// Repetitions, and the limits that keep a run and a place from going on for ever.
vi.mock("@/lib/db", async () => import("./psql-db"));
vi.mock("@/lib/workflows/areas", async (original) =>
  (await import("./workflows-run-area")).withTestSteps(await original()),
);
vi.mock("@/lib/workflows/handlers", async (original) =>
  (await import("./workflows-run-area")).withTestHandlers(await original()),
);

beforeAll(setUpRuns);
afterEach(() => {
  limit(null);
  reset();
});
afterAll(tearDownRuns);

describe("a repetition", () => {
  it("repeats for each, goes on with the others after one that failed, and then after the repetition", async () => {
    const of = await publish(
      flow(
        [
          START,
          listOf("3"),
          eachOf("all.tasks"),
          ["check", "test.refuse", { two: "{{loop.item.title}}" }],
          create("in", "Nummer {{loop.item.title}}"),
          create("after", "Danach {{start.task.title}}"),
        ],
        "start > all",
        "all > loop",
        "loop.each > check",
        "check > in",
        "loop.done > after",
      ),
    );
    await addTask("Lauf");
    await work();
    expectRuns(of, "failed value_unavailable");
    expect(ordered()).toEqual(["Nummer 1", "Nummer 3", "Danach Lauf"]);
    expect(steps(of)).toEqual([
      ...["start next done", "all next done", "loop done done"],
      ...["check/1 next done", "in/1 next done"],
      "check/2 failed value_unavailable",
      ...["check/3 next done", "in/3 next done", "after next done"],
    ]);
  });

  it("repeats within a repetition, each time with what belongs to the pass", async () => {
    const of = await publish(
      flow(
        [
          START,
          listOf("2"),
          eachOf("all.tasks"),
          ["more", "test.list", { size: "2" }],
          ["inner", "flow.each", { list: "more.tasks" }],
          create("in", "{{loop.item.title}}.{{inner.item.title}}"),
          create("mid", "nach {{loop.item.title}}"),
        ],
        "start > all",
        "all > loop",
        "loop.each > more",
        "more > inner",
        "inner.each > in",
        "inner.done > mid",
      ),
    );
    await addTask("Lauf");
    await work();
    expectRuns(of, "done");
    expect(ordered()).toEqual([
      ...["1.1", "1.2", "nach 1", "2.1", "2.2", "nach 2"],
    ]);
    expect(steps(of)).toContain("in/2.1 next done");
  });

  it("goes past a repetition of nothing", async () => {
    const of = await publish(
      flow(
        [
          START,
          listOf("0"),
          eachOf("all.tasks"),
          create("in", "x"),
          create("out", "y"),
        ],
        "start > all",
        "all > loop",
        "loop.each > in",
        "loop.done > out",
      ),
    );
    await addTask("Lauf");
    await work();
    expectRuns(of, "done");
    expect(ordered()).toEqual(["y"]);
  });
});

describe("the limits", () => {
  const long = (size: string) =>
    flow(
      [
        START,
        listOf(size),
        eachOf("all.tasks"),
        create("in", "{{loop.item.title}}"),
      ],
      "start > all",
      "all > loop",
      "loop.each > in",
    );

  it("end a run of too many steps or passes and say so", async () => {
    limit({ steps: 4, passes: 1000, runs: 100 });
    const many = await publish(long("3"));
    await addTask("Lauf");
    await work();
    expectRuns(many, "failed too_many_steps");
    // The trigger does not count.
    expect(ordered()).toEqual(["1", "2"]);
    reset();

    limit({ steps: 100, passes: 2, runs: 100 });
    const passes = await publish(long("3"));
    await addTask("Lauf");
    await work();
    expectRuns(passes, "failed too_many_passes");
    expect(ordered()).toEqual([]);
  });

  it("let further runs of a place wait for a free one, but none for one that sleeps", async () => {
    limit({ steps: 100, passes: 100, runs: 1 });
    const of = await publish(
      flow(
        [START, create("one", "1"), create("two", "2")],
        "start > one",
        "one > two",
      ),
    );
    const begun = () =>
      sql(
        `SELECT count(*) FROM app.automation_run WHERE automation_id = '${of.id}' AND status = 'waiting' AND began_at IS NOT NULL`,
      );
    await addTask("a");
    await addTask("b");
    await work(1);
    expect(begun()).toBe("1");
    await work(1);
    expectRuns(of, "done", "waiting");
    await work();
    expectRuns(of, "done", "done");
    expect(ordered()).toEqual(["1", "2", "1", "2"]);
    reset();

    const slow = await publish(
      flow(
        [START, ["wait", "flow.wait", { time: { amount: 1, unit: "hours" } }]],
        "start > wait",
      ),
    );
    await addTask("b");
    await addTask("c");
    await work();
    expectRuns(slow, "waiting", "waiting");
    expect(steps(slow)).toHaveLength(4);
  });
});
