import type { PoolClient } from "pg";
import { expect, it, vi } from "vitest";
import { describeNeighbours } from "./neighbours";
import { describeMissing } from "./requirements";

const clientWith = (rows: object[]) => {
  const query = vi.fn(async (text: string, values: unknown[]) => {
    void values;
    return { rows: text.includes("FROM field_definition") ? [] : rows };
  });
  return { query, client: { query } as unknown as PoolClient };
};
const other = (id: string) => ({
  id,
  shortId: `WEB-${id}`,
  title: id,
  statusCategory: "open" as const,
});

it("gives each task its neighbours, read at once", async () => {
  const { client, query } = clientWith([
    { owner: "a", field: "subtasks", task: other("b") },
    { owner: "b", field: "parent", task: other("a") },
    { owner: "a", field: "subtasks", task: other("c") },
  ]);
  const tasks = ["a", "b"].map((id) => ({
    id,
    task: { parent: null, subtasks: [] },
  }));
  await describeNeighbours(client, tasks);
  expect(tasks.map(({ task }) => task)).toEqual([
    { parent: null, subtasks: [other("b"), other("c")] },
    { parent: other("a"), subtasks: [] },
  ]);
  expect(query).toHaveBeenCalledTimes(1);
  // Nobody asked for the dependencies.
  expect(query.mock.calls[0]![0]).not.toContain("task_dependency");
});

it("reads nothing that no task was asked for", async () => {
  const { client, query } = clientWith([]);
  const tasks = [{ id: "a", task: { title: "A" } }];
  await describeNeighbours(client, tasks);
  await describeMissing(client, tasks);
  await describeNeighbours(client, []);
  await describeMissing(client, []);
  expect(query).not.toHaveBeenCalled();
});

it("tells which tasks are incomplete with one question for all", async () => {
  const { client, query } = clientWith([
    { taskId: "b", fieldId: "f", projectId: null },
  ]);
  const tasks: { id: string; task: { incomplete: boolean } }[] = ["a", "b"].map(
    (id) => ({ id, task: { incomplete: null as unknown as boolean } }),
  );
  await describeMissing(client, tasks);
  expect(tasks.map(({ task }) => task.incomplete)).toEqual([false, true]);
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0]![1]).toEqual([["a", "b"]]);
});
