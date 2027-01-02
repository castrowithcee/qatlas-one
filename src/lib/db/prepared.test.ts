import type { PoolClient } from "pg";
import { expect, it, vi } from "vitest";
import { PLAN_ONCE, preparing, unprepared } from "./prepared";

function connection() {
  const query = vi.fn(async (...args: unknown[]) => args);
  return { client: { query } as unknown as PoolClient, query };
}

it("gives the same query the same name, another one another", async () => {
  const { client, query } = connection();
  const prepared = preparing(client);
  await prepared.query("SELECT $1", [1]);
  await prepared.query("SELECT $1", [2]);
  await preparing(client).query("WITH a AS (SELECT 1) SELECT * FROM a");
  const given = query.mock.calls.map(
    ([query]) => query as { name: string; text: string; values: unknown[] },
  );
  expect(given.map(({ values }) => values)).toEqual([[1], [2], undefined]);
  expect(given[0]!.name).toBe(given[1]!.name);
  expect(given[2]!.name).not.toBe(given[0]!.name);
});

it("leaves everything else as it is", async () => {
  const { client, query } = connection();
  const prepared = preparing(client);
  await prepared.query("SAVEPOINT one");
  await prepared.query({ text: "SELECT 1" });
  expect(query.mock.calls.map(([query]) => query)).toEqual([
    "SAVEPOINT one",
    { text: "SELECT 1" },
  ]);
});

it("plans a query for its values, and the next one once again", async () => {
  const { client, query } = connection();
  await preparing(client).query(unprepared("SELECT $1", [1]));
  expect(query.mock.calls.map(([query]) => query)).toEqual([
    "SET LOCAL plan_cache_mode = auto",
    { text: "SELECT $1", values: [1] },
    PLAN_ONCE,
  ]);
});

it("prepares only so many on one connection", async () => {
  const { client, query } = connection();
  const prepared = preparing(client);
  for (let n = 0; n < 400; n += 1) await prepared.query(`SELECT ${n}`);
  const isNamed = (query: unknown) => typeof query === "object";
  const named = query.mock.calls.filter(([query]) => isNamed(query)).length;
  expect(named).toBeLessThan(400);
  await prepared.query("SELECT 0");
  await prepared.query("SELECT 399");
  expect(query.mock.calls.slice(-2).map(([query]) => isNamed(query))).toEqual([
    true,
    false,
  ]);
});
