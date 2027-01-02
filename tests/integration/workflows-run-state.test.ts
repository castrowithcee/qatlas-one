import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { changeTask } from "@/lib/tasks";
import { carryOutNextStep } from "@/lib/workflows/run";
import { sql } from "./persoenlicher-bereich-daten";
import { disturb, eachOf, listOf } from "./workflows-run-area";
import {
  addTask,
  create,
  expectRuns,
  flow,
  member,
  ordered,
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

// Where a run is: one that waits, a worker that ends at any point, and several of them at once.
vi.mock("@/lib/db", async () => import("./psql-db"));
vi.mock("@/lib/workflows/areas", async (original) =>
  (await import("./workflows-run-area")).withTestSteps(await original()),
);
vi.mock("@/lib/workflows/handlers", async (original) =>
  (await import("./workflows-run-area")).withTestHandlers(await original()),
);

beforeAll(setUpRuns);
afterEach(() => {
  disturb.after = undefined;
  reset();
});
afterAll(tearDownRuns);

describe("waiting", () => {
  const waiting = (time: object) =>
    flow(
      [START, ["wait", "flow.wait", { time }], create("then", "Weiter")],
      "start > wait",
      "wait > then",
    );
  const restOf = (id: string) =>
    Number(
      sql(
        `SELECT round(extract(epoch FROM next_attempt_at - began_at)) FROM app.automation_run WHERE automation_id = '${id}'`,
      ),
    );

  it("holds up nobody and goes on when the time has come", async () => {
    const of = await publish(waiting({ amount: 2, unit: "hours" }));
    await addTask("Lauf");
    await work();
    expectRuns(of, "waiting");
    expect(steps(of)).toEqual(["start next done", "wait running"]);
    expect(Math.abs(restOf(of.id) - 7200)).toBeLessThan(5);

    const other = await publish(
      flow([START, create("one", "Anderer")], "start > one"),
    );
    await addTask("Zweiter");
    await work();
    expectRuns(other, "done");
    expectRuns(of, "waiting", "waiting");
    expect(ordered()).toEqual(["Anderer"]);

    wake(of);
    await work();
    expectRuns(of, "done", "done");
    expect(ordered()).toEqual(["Anderer", "Weiter", "Weiter"]);
  });

  it("until a date follows the date, goes on at once when it is over and fails without one", async () => {
    const of = await publish(waiting({ data: "start.task.deadline" }));
    await addTask("Vorbei", { deadline: { date: "2020-01-01" } });
    await addTask("Ohne");
    await work();
    expectRuns(of, "done", "failed no_date");

    const id = await addTask("Lang", { deadline: { date: "2090-01-01" } });
    await work();
    expect(runs(of)[2]).toBe("waiting");
    const version = () =>
      Number(sql(`SELECT version FROM app.task WHERE id = '${id}'`));
    const move = (date: string) =>
      changeTask(member, id, { deadline: { date }, version: version() });
    await move("2091-01-01");
    wake(of);
    await work();
    expect(runs(of)[2]).toBe("waiting");
    await move("2021-01-01");
    wake(of);
    await work();
    expect(runs(of)[2]).toBe("done");
  });
});

describe("a worker that ends", () => {
  const long = () =>
    flow(
      [
        START,
        listOf("2"),
        eachOf("all.tasks"),
        create("in", "Nummer {{loop.item.title}}"),
        ["wait", "flow.wait", { time: { amount: 1, unit: "minutes" } }],
        create("last", "Ende"),
      ],
      "start > all",
      "all > loop",
      "loop.each > in",
      "loop.done > wait",
      "wait > last",
    );

  it("within any step leaves a run that goes on with that step", async () => {
    const of = await publish(long());
    await addTask("Lauf");
    let breaks = 0;
    let isSecond = false;
    // The first time every step ends after its work, without having written that it is done.
    disturb.after = () => {
      isSecond = !isSecond;
      if (isSecond) {
        breaks++;
        throw new Error("gone");
      }
    };
    for (let n = 0; n < 40 && runs(of)[0] === "waiting"; n++) {
      wake(of);
      await work(1);
    }
    expectRuns(of, "done");
    // The trigger, the list, the repetition, two passes, the end, and the wait before and after its time.
    expect(breaks).toBe(8);
    expect(ordered()).toEqual(["Nummer 1", "Nummer 2", "Ende"]);
    expect(steps(of)).toHaveLength(7);
  });

  it("does not matter to others, and two never do the same step", async () => {
    const of = await publish(
      flow(
        [
          START,
          listOf("3"),
          eachOf("all.tasks"),
          create("in", "{{start.task.title}}"),
        ],
        "start > all",
        "all > loop",
        "loop.each > in",
      ),
    );
    for (const title of ["a", "b", "c", "d"]) await addTask(title);
    const worker = async () => {
      for (let n = 0; n < 60; n++) if (!(await carryOutNextStep())) return;
    };
    await Promise.all([worker(), worker(), worker()]);
    await work();
    expectRuns(of, "done", "done", "done", "done");
    expect(ordered().sort()).toEqual([..."aaabbbcccddd"]);
    expect(steps(of)).toHaveLength(4 * 6);
  });

  it("gives up a step that fails each time, and says so", async () => {
    const of = await publish(
      flow([START, create("one", "Nie")], "start > one"),
    );
    await addTask("Lauf");
    disturb.after = (type) => {
      if (type === "task.create") throw new Error("broken");
    };
    for (let n = 0; n < 5; n++) {
      wake(of);
      await work(2);
    }
    expectRuns(of, "failed error");
    expect(steps(of)).toEqual(["start next done", "one failed error"]);
    expect(ordered()).toEqual([]);
  });
});
