import type { PoolClient } from "pg";
import type { TaskDate } from "./rules";

const FIELDS = ["planned", "deadline"] as const;
type Dates = Record<(typeof FIELDS)[number], TaskDate | null>;

/**
 * A date that a workflow set sets off no other one when it comes, until somebody else sets it. The database notes that
 * with every change of a date. Only a date that is set to what it is already is no change, which this tells it.
 */
export async function confirmDates(
  client: PoolClient,
  taskId: string,
  given: Partial<Dates>,
  before: Dates,
  after: Dates,
): Promise<void> {
  const same = FIELDS.filter(
    (field) =>
      given[field] &&
      JSON.stringify(before[field]) === JSON.stringify(after[field]),
  );
  if (same.length === 0) return;
  await client.query("SELECT app.confirm_task_dates($1, $2::text[])", [
    taskId,
    same,
  ]);
}
