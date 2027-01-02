import { seesPlace } from "@/lib/automations/check";
import { isId } from "@/lib/automations/rules";
import { readValue } from "@/lib/workflows/data";
import {
  Refused,
  type AreaHandlers,
  type Reference,
  type StepFailure,
} from "@/lib/workflows/handler";

/** Carrying out what notifications bring to workflows, see workflow.ts. */

/** As the functions of the database name what something is about. */
export const objectType = ({ type }: Reference) =>
  type === "entry" ? "base_entry" : type;

export const NOTIFICATION_HANDLERS: AreaHandlers = {
  steps: {
    "notification.send": {
      async check({ client, place }, settings, known) {
        const to = readValue(settings.to);
        if (!to || !("literal" in to)) return { ok: settings };
        const accountId = to.literal as string;
        const { placeId = place.placeId } = known(settings.about);
        return (await seesPlace(client, { ...place, placeId }, accountId))
          ? { ok: { ...settings, to: accountId.toLowerCase() } }
          : { message: "Only an account that sees what it is about." };
      },
      async run({ client, runId, object, value }, settings) {
        const about = await object(settings.about);
        const to = await value(settings.to);
        const account = "literal" in to ? to.literal : to.value;
        if (account === null) return { nothing: "no_recipient" };
        if (!isId(account)) throw new Refused("value_unavailable");
        const { rows } = await client.query<{ reason: StepFailure | null }>(
          "SELECT app.notify_of_automation($1, $2, $3, $4) AS reason",
          [runId, account, objectType(about), about.id],
        );
        if (rows[0]!.reason !== null) throw new Refused(rows[0]!.reason);
        return {};
      },
    },
  },
};
