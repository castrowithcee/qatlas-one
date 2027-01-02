import { z } from "zod";

/** What one workflow may take of the instance, a setting of its operator. Without database access. */

const count = (max: number) => z.int().min(1).max(max);
export const workflowLimitsSchema = z.strictObject({
  /** Of one run, those of every pass counted. The run ends with the one that is too many. */
  steps: count(100_000),
  /** Of one repetition. A longer list is not begun. */
  passes: count(10_000),
  /** Runs at the same time in one place, without those that wait for their time. Further ones begin later. */
  runs: count(1_000),
});
export type WorkflowLimits = z.output<typeof workflowLimitsSchema>;

/** Far beyond what people build: they stop a mistake, not work. */
export const DEFAULT_WORKFLOW_LIMITS: WorkflowLimits = {
  steps: 10_000,
  passes: 1_000,
  runs: 100,
};
