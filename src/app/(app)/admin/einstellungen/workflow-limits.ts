import {
  WORKFLOW_LIMIT_NAMES,
  type WorkflowLimits,
} from "@/lib/workflows/limits";

/** What stands in the inputs. */
export type WorkflowLimitTexts = Record<keyof WorkflowLimits, string>;

export const workflowLimitTexts = (
  valueOf: (name: keyof WorkflowLimits) => unknown,
): WorkflowLimitTexts =>
  Object.fromEntries(
    WORKFLOW_LIMIT_NAMES.map((name) => [
      name,
      String(valueOf(name) ?? "").trim(),
    ]),
  ) as WorkflowLimitTexts;
