import { checkWebhookCall } from "@/lib/automations/check";
import { objectType } from "@/lib/notifications/workflow-steps";
import {
  Refused,
  type AreaHandlers,
  type StepFailure,
} from "@/lib/workflows/handler";

/** Carrying out what webhooks bring to workflows, see workflow.ts. */
export const WEBHOOK_HANDLERS: AreaHandlers = {
  steps: {
    "webhook.call": {
      async check({ client, place }, settings) {
        const checked = await checkWebhookCall(
          client,
          place,
          { type: "call_webhook", webhookId: settings.webhookId as string },
          "place",
        );
        return "message" in checked
          ? checked
          : { ok: { ...settings, webhookId: checked.ok.webhookId } };
      },
      async run({ client, runId, object }, settings) {
        const about = await object(settings.about);
        const { rows } = await client.query<{ reason: StepFailure | null }>(
          "SELECT app.call_automation_webhook($1, $2, $3, $4) AS reason",
          [runId, settings.webhookId, objectType(about), about.id],
        );
        if (rows[0]!.reason !== null) throw new Refused(rows[0]!.reason);
        return {};
      },
    },
  },
};
