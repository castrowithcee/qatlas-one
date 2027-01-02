import type { PoolClient } from "pg";
import { expect, it, vi } from "vitest";
import { linksOfKindSql, selectLinks } from "./read";

const ID = "0b0c9a52-6f0e-4f0a-8f5b-3f1c2a7d9e10";
const OTHER = "1b0c9a52-6f0e-4f0a-8f5b-3f1c2a7d9e10";

const readBy = (kind: Parameters<typeof linksOfKindSql>[0]) =>
  linksOfKindSql(kind)
    .split(" UNION ")
    .map((part) => {
      const [, direction] = /DISTINCT '(\w+)'/.exec(part)!;
      const [, table, column] = /FROM (\w+) l WHERE l\.(\w+) = \$1$/.exec(
        part.trim(),
      )!;
      return `${direction} ${table}.${column}`;
    });

it("reads every table once per direction in which it can name the kind", () => {
  expect(readBy("task")).toEqual([
    "outgoing object_link.source_task_id",
    "incoming object_link.target_task_id",
    "incoming page_reference.target_task_id",
    "outgoing task_reference.task_id",
    "incoming task_reference.target_task_id",
    "incoming board_reference.target_task_id",
    "incoming base_entry_reference.target_task_id",
  ]);
  expect(readBy("teamspace")).toEqual([
    "incoming board_reference.target_teamspace_id",
  ]);
  expect(readBy("base_entry")).toEqual([
    "outgoing base_entry_reference.entry_id",
  ]);
});

it("asks for titles only where there are links, and joins only their kinds", async () => {
  const ends: object[] = [];
  const query = vi.fn(async (text: string) => ({
    rows: text.includes("count_hidden_links")
      ? [{ count: 2 }]
      : text.includes("unnest")
        ? ends.map((end) => ({ ...end, title: "Plan", shortId: null }))
        : ends,
  }));
  const read = () =>
    selectLinks({ query } as unknown as PoolClient, "task", ID, {
      limit: 1,
      after: null,
    });
  expect(await read()).toEqual({ items: [], hidden: 2, next: null });
  expect(query).toHaveBeenCalledTimes(2);

  const end = {
    direction: "outgoing",
    origin: "manual",
    kind: "page",
    id: OTHER,
  };
  ends.push(end, { ...end, origin: "text" });
  expect(await read()).toEqual({
    items: [{ ...end, title: "Plan", shortId: null }],
    hidden: 2,
    next: end,
  });
  const titles = query.mock.calls
    .map(([text]) => text)
    .find((text) => text.includes("unnest"))!;
  expect(titles).toContain("LEFT JOIN page p");
  expect(titles).not.toContain("LEFT JOIN task t");
});
