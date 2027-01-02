import { createHash } from "node:crypto";
import type { PoolClient, QueryConfig } from "pg";
import { sharedTransaction } from "./shared";

/**
 * PostgreSQL plans a prepared query once for all values. Left to itself it mostly decides against that, because the
 * policies make it expect far more rows than there are. For one transaction.
 */
export const PLAN_ONCE = "SET LOCAL plan_cache_mode = force_generic_plan";
const PLAN_EACH_TIME = "SET LOCAL plan_cache_mode = auto";

/** Per connection, each takes up to 0.3 MB in PostgreSQL. What comes after them is planned each time. */
const MAX_PREPARED = 150;

/** Such as for the trash, which shows more than other reads may see. */
const SETTING = /\bset_config\((?!'work_mem')/;

const preparedOn = new WeakMap<PoolClient, Set<string>>();
const eachTime = new WeakSet<QueryConfig>();

/**
 * A query whose best plan depends on its values, such as how many there are, so that it is planned for them each time.
 */
export function unprepared(text: string, values: unknown[]): QueryConfig {
  const query = { text, values };
  eachTime.add(query);
  return query;
}

/**
 * The same connection in a transaction with PLAN_ONCE, on which a query that came before is neither parsed nor planned
 * again. The policies make that take as long as many a query itself. A plan holds for every actor: who acts is read
 * while it runs. Only for queries with their values apart from the text.
 */
export function preparing(client: PoolClient): PoolClient {
  const names = preparedOn.get(client) ?? new Set<string>();
  preparedOn.set(client, names);
  const run = client.query.bind(client) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  const query = async (text: string | QueryConfig, values?: unknown[]) => {
    if (typeof text !== "string") {
      if (!eachTime.has(text)) return run(text, values);
      await run(PLAN_EACH_TIME);
      const result = await run(text);
      await run(PLAN_ONCE);
      return result;
    }
    if (SETTING.test(text)) {
      // Neither may this turn use what others found out without the setting, nor they what it finds out.
      const shared = sharedTransaction.getStore();
      if (shared) shared.answers = undefined;
    }
    // Nothing else can be planned.
    if (!/^\s*(SELECT|WITH)\b/.test(text)) return run(text, values);
    const name = createHash("sha256").update(text).digest("base64url");
    if (!names.has(name) && names.size >= MAX_PREPARED) {
      return run(text, values);
    }
    names.add(name);
    return run({ name, text, values });
  };
  return Object.create(client, { query: { value: query } }) as PoolClient;
}
