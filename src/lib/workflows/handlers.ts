import { BASE_HANDLERS } from "@/lib/bases/workflow-steps";
import { NOTIFICATION_HANDLERS } from "@/lib/notifications/workflow-steps";
import { TASK_HANDLERS } from "@/lib/tasks/workflow-steps";
import { WEBHOOK_HANDLERS } from "@/lib/webhooks/workflow-steps";
import { CONTROL_HANDLERS } from "./control-steps";
import { createHandlers } from "./handler";

/** What carries out the steps in areas.ts. Server code alone. */
export const WORKFLOW_HANDLERS = createHandlers([
  CONTROL_HANDLERS,
  TASK_HANDLERS,
  BASE_HANDLERS,
  NOTIFICATION_HANDLERS,
  WEBHOOK_HANDLERS,
]);
