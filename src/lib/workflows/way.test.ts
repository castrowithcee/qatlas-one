import { describe, expect, it } from "vitest";
import { readWorkflow, type Workflow } from "./schema";
import { firstPass, goOn, repeats, type Loop } from "./way";

/** Connections as "from.outlet > to". The types of the steps do not matter here. */
function ways(...lines: string[]): Workflow {
  const connections = lines.map((line) => {
    const [from = "", to = ""] = line.split(" > ");
    const [step = "", outlet = "next"] = from.split(".");
    return { from: step, outlet, to };
  });
  const ids = new Set(connections.flatMap(({ from, to }) => [from, to]));
  const read = readWorkflow({
    version: 1,
    steps: [...ids].map((id) => ({ id, type: "flow.if" })),
    connections,
  });
  if (!read.ok) throw new Error(JSON.stringify(read.issues));
  return read.workflow;
}

const workflow = ways(
  "start > outer",
  "outer.each > inner",
  "inner.each > mark",
  "inner.done > tell",
  "outer.done > end",
);
const outer: Loop = { stepId: "outer", pass: [], count: 2 };
const inner: Loop = { stepId: "inner", pass: [1], count: 2 };
const from = (stepId: string, outlet: string | null, pass: number[]) => ({
  stepId,
  outlet,
  pass,
});

describe("where a run goes", () => {
  it("follows the outlet, and ends where none is connected", () => {
    expect(goOn(workflow, from("start", "next", []), [])).toEqual({
      ...{ next: "outer", pass: [], closed: [] },
    });
    expect(goOn(workflow, from("end", "next", []), [])).toMatchObject({
      next: null,
    });
    expect(goOn(workflow, from("start", null, []), [])).toMatchObject({
      next: null,
    });
  });

  it("goes through every pass and then on, also out of two repetitions at once", () => {
    expect(firstPass(workflow, "inner", [1])).toEqual({
      ...{ next: "mark", pass: [1, 1], closed: [] },
    });
    const loops = [outer, inner];
    expect(goOn(workflow, from("mark", "next", [1, 1]), loops)).toEqual({
      ...{ next: "mark", pass: [1, 2], closed: [] },
    });
    expect(goOn(workflow, from("mark", "next", [1, 2]), loops)).toEqual({
      ...{ next: "tell", pass: [1], closed: ["inner"] },
    });
    expect(goOn(workflow, from("tell", "next", [1]), [outer])).toEqual({
      ...{ next: "inner", pass: [2], closed: [] },
    });
    const last = { ...inner, pass: [2] };
    const short = ways(
      "start > outer",
      "outer.each > inner",
      "inner.each > mark",
      "outer.done > end",
    );
    expect(goOn(short, from("mark", "next", [2, 2]), [outer, last])).toEqual({
      ...{ next: "end", pass: [], closed: ["inner", "outer"] },
    });
  });

  it("goes on with the next pass after one that failed", () => {
    expect(
      goOn(workflow, from("mark", null, [1, 1]), [outer, inner]),
    ).toMatchObject({ next: "mark", pass: [1, 2] });
    // A repetition that fails itself ends the pass around it.
    expect(goOn(workflow, from("inner", null, [1]), [outer])).toMatchObject({
      ...{ next: "inner", pass: [2] },
    });
  });

  it("ends with its pass when it is done again alone", () => {
    const again = (stepId: string, pass: number[], within: number) =>
      goOn(workflow, { stepId, outlet: "next", pass, within }, [outer, inner]);
    expect(again("mark", [1, 1], 2)).toEqual({
      ...{ next: null, pass: [1, 1], closed: [] },
    });
    // A repetition within that pass has all of its own.
    expect(again("mark", [1, 1], 1)).toMatchObject({ pass: [1, 2] });
    expect(again("tell", [1], 1)).toMatchObject({ next: null, pass: [1] });
  });

  it("repeats nothing without items or a way for each", () => {
    expect(repeats(workflow, "outer", [1])).toBe(true);
    expect(repeats(workflow, "outer", [])).toBe(false);
    expect(repeats(ways("outer.done > end"), "outer", [1])).toBe(false);
  });
});
