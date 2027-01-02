import { z } from "zod";

/** What one workflow may take of the instance, a setting of its operator. Without database access. */

const MAX = { steps: 100_000, passes: 10_000, runs: 1_000 };
const count = (name: keyof typeof MAX) => z.int().min(1).max(MAX[name]);
export const workflowLimitsSchema = z.strictObject({
  /** Of one run, those of every pass counted. The run ends with the one that is too many. */
  steps: count("steps"),
  /** Of one repetition. A longer list is not begun. */
  passes: count("passes"),
  /** Runs at the same time in one place, without those that wait for their time. Further ones begin later. */
  runs: count("runs"),
});
export type WorkflowLimits = z.output<typeof workflowLimitsSchema>;

export const WORKFLOW_LIMIT_NAMES = [
  "steps",
  "passes",
  "runs",
] as const satisfies readonly (keyof WorkflowLimits)[];
export const WORKFLOW_LIMIT_BOUNDS = {
  steps: { min: 1, max: MAX.steps },
  passes: { min: 1, max: MAX.passes },
  runs: { min: 1, max: MAX.runs },
};

/** Far beyond what people build: they stop a mistake, not work. */
export const DEFAULT_WORKFLOW_LIMITS: WorkflowLimits = {
  steps: 10_000,
  passes: 1_000,
  runs: 100,
};
