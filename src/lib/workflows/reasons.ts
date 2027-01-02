import {
  BASE_CANCEL_REASONS,
  BASE_FAILURE_REASONS,
  BASE_PAUSE_REASONS,
} from "@/lib/automations/base-rules";
import { FAILURE_REASONS, NOTHING_TO_DO } from "@/lib/automations/rules";

/** Why a step that goes through entries had nothing to do. */
export const NOTHING_FOUND = "nothing_found";

/** Why a run or one of its steps ended as it did. Without server code, for the API and for windows. */
export const WORKFLOW_REASONS = [
  ...new Set([
    ...BASE_PAUSE_REASONS,
    ...BASE_CANCEL_REASONS,
    ...BASE_FAILURE_REASONS,
    ...FAILURE_REASONS,
    ...NOTHING_TO_DO,
    ...([
      "object_unavailable",
      "comment_unavailable",
      "not_in_project",
      "too_many_subtasks",
      "no_date",
      "too_many_steps",
      "too_many_passes",
      "table_unavailable",
      "search_too_slow",
      NOTHING_FOUND,
    ] as const),
  ]),
];
export type WorkflowReason = (typeof WORKFLOW_REASONS)[number];

/** queued: has not begun. waiting: for its time. */
export const RUN_STATES = [
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
  "canceled",
] as const;
export type RunState = (typeof RUN_STATES)[number];
