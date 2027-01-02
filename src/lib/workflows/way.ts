import type { Workflow } from "./schema";

/** Where a run goes after a step. Without database access. */

/** A repetition that is under way, and in which pass around it. */
export type Loop = { stepId: string; pass: number[]; count: number };
export type Position = {
  /** Null when the run is over. */
  next: string | null;
  /** From 1, the last one is that of the innermost repetition. */
  pass: number[];
  /** The repetitions that are over with it. */
  closed: string[];
};

const follow = (
  { connections }: Workflow,
  from: string,
  outlet: string,
): string | null =>
  connections.find((one) => one.from === from && one.outlet === outlet)?.to ??
  null;

/** Whether the repetition has anything to go through. Without a way for each there is nothing to do but the rest. */
export const repeats = (
  workflow: Workflow,
  stepId: string,
  items: readonly unknown[],
): boolean => items.length > 0 && follow(workflow, stepId, "each") !== null;

/**
 * After the step has left by this outlet, null after one that failed. Where a way ends, the next pass of the repetition
 * around it begins, and after the last one what comes after the repetition. So one pass that fails ends none of the
 * others.
 */
export function goOn(
  workflow: Workflow,
  from: {
    stepId: string;
    outlet: string | null;
    pass: number[];
    /** The way ends with its pass this deep, for a step that is done again after the other passes. */
    within?: number;
  },
  loops: readonly Loop[],
): Position {
  const { stepId, outlet, within = 0 } = from;
  let { pass } = from;
  let next = outlet === null ? null : follow(workflow, stepId, outlet);
  const closed: string[] = [];
  while (next === null && pass.length > within) {
    const around = pass.slice(0, -1);
    const at = pass.at(-1)!;
    const loop = loops.find((one) => one.pass.length === around.length);
    if (!loop) throw new Error("A pass without its repetition");
    if (at < loop.count) {
      return {
        next: follow(workflow, loop.stepId, "each"),
        pass: [...around, at + 1],
        closed,
      };
    }
    closed.push(loop.stepId);
    next = follow(workflow, loop.stepId, "done");
    pass = around;
  }
  return { next, pass, closed };
}

/** The first pass of a repetition that begins. */
export const firstPass = (
  workflow: Workflow,
  stepId: string,
  pass: number[],
): Position => ({
  next: follow(workflow, stepId, "each"),
  pass: [...pass, 1],
  closed: [],
});
