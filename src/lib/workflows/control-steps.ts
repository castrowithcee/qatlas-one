import { z } from "zod";
import { casesSchema, conditionsSchema, durationSchema } from "./check";
import { OTHERWISE } from "./control";
import { readValue } from "./data";
import { isMet } from "./found";
import { Refused, type AreaHandlers, type StepRun } from "./handler";

/** The steps that decide how a workflow goes on. */

/** What something is compared with. Data that is empty is nothing that it could be like. */
async function wantedOf(
  run: StepRun,
  values: readonly unknown[],
): Promise<unknown[]> {
  const wanted: unknown[] = [];
  for (const raw of values) {
    const value = await run.value(raw);
    if ("literal" in value) wanted.push(value.literal);
    else if (value.value !== null) wanted.push(...[value.value].flat());
  }
  return wanted;
}

/** Null when it is over already. Days and weeks go by the clock of the place, also when that is changed. */
async function afterDuration(
  { client, since, zone }: StepRun,
  { amount, unit }: z.output<typeof durationSchema>,
): Promise<string | null> {
  const { rows } = await client.query<{ at: string | null }>(
    `SELECT CASE WHEN x.at > clock_timestamp() THEN x.at::text END AS at
       FROM (SELECT CASE WHEN $3::text IN ('days', 'weeks')
                         THEN ($1::timestamptz AT TIME ZONE $2 + ($4::text || ' ' || $3::text)::interval) AT TIME ZONE $2
                         ELSE $1::timestamptz + ($4::text || ' ' || $3::text)::interval END AS at) x`,
    [since, zone, unit, String(amount)],
  );
  return rows[0]!.at;
}

/** A day comes with its beginning. */
async function atDate(
  { client }: StepRun,
  date: string,
  zone: string,
): Promise<string | null> {
  const { rows } = await client.query<{ at: string | null }>(
    `SELECT CASE WHEN x.at > clock_timestamp() THEN x.at::text END AS at
       FROM (SELECT CASE WHEN $1::text ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN $1::text::timestamp AT TIME ZONE $2
                         ELSE $1::text::timestamptz END AS at) x`,
    [date, zone],
  );
  return rows[0]!.at;
}

export const CONTROL_HANDLERS: AreaHandlers = {
  steps: {
    "flow.if": {
      async run(run, { match, conditions }) {
        // All of them until one is not met, or none until one is.
        let isMatch = match === "all";
        for (const one of conditionsSchema.parse(conditions)) {
          const found = await run.read(one.data);
          const wanted = await wantedOf(run, one.values);
          const met = await isMet(found, one.comparison, wanted);
          if (met === isMatch) continue;
          isMatch = met;
          break;
        }
        return { outlet: isMatch ? "met" : OTHERWISE };
      },
    },
    "flow.switch": {
      async run(run, { data, cases }) {
        const found = await run.read(data);
        for (const { outlet, values } of casesSchema.parse(cases)) {
          if (await isMet(found, "eq", await wantedOf(run, values))) {
            return { outlet };
          }
        }
        return { outlet: OTHERWISE };
      },
    },
    "flow.each": {
      async run(run, { list }) {
        const items = await run.list(list);
        if (items.length > run.limits.passes) {
          throw new Refused("too_many_passes");
        }
        return { items };
      },
    },
    "flow.wait": {
      async run(run, { time }) {
        const duration = durationSchema.safeParse(time);
        if (duration.success) {
          const wakesAt = await afterDuration(run, duration.data);
          return wakesAt === null ? {} : { wakesAt };
        }
        const value = readValue(time);
        const date = value && "data" in value && (await run.read(value.data));
        // Going on at once would do now what is meant for that date, and waiting for one that may never come would hide
        // it. Once there is a date, somebody can go on from here.
        if (!date || typeof date.value !== "string") {
          throw new Refused("no_date");
        }
        // Read again whenever the time has come, so that a date that has moved on is waited for.
        const wakesAt = await atDate(run, date.value, date.zone ?? run.zone);
        return wakesAt === null ? {} : { wakesAt };
      },
    },
  },
};
