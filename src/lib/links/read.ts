import type { PoolClient } from "pg";
import type { Actor } from "@/lib/auth/actor";
import { withActingAccount } from "@/lib/db";
import {
  isPrivateTaskSql,
  PRIVATE_PLACES,
  type ExportScope,
} from "@/lib/places/private";
import { shortIdSql } from "@/lib/tasks/short-id";
import type { LinkKind } from "./address";

/**
 * The links of an object at both ends. Row level security shows those whose two ends the actor sees;
 * of the others it learns the number.
 */

export type LinkDirection = "incoming" | "outgoing";
export type LinkOrigin = "manual" | "text" | "description";
export type Link = {
  /** Outgoing: this object names the other one, or the link was made at it. */
  direction: LinkDirection;
  origin: LinkOrigin;
  kind: LinkKind;
  id: string;
  /** Of an entry of a base its name, empty when it has none. */
  title: string;
  /** Of a task alone. */
  shortId: string | null;
};
export type LinkCursor = Pick<Link, "direction" | "origin" | "kind" | "id">;
export type LinkList = {
  items: Link[];
  /** Entries whose other end the actor does not see. */
  hidden: number;
  next: LinkCursor | null;
};

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Sees the object, one in the trash not. */
const VISIBLE_SQL: Record<LinkKind, string> = {
  page: "SELECT 1 FROM page WHERE id = $1 AND deleted_at IS NULL",
  task: "SELECT 1 FROM task WHERE id = $1 AND deleted_at IS NULL",
  project: "SELECT 1 FROM project WHERE id = $1",
  board: "SELECT 1 FROM board WHERE id = $1 AND deleted_at IS NULL",
  teamspace: "SELECT 1 FROM teamspace WHERE id = $1",
  base_entry: "SELECT 1 WHERE app.sees_base_entry($1)",
};

/**
 * SQL for the links of an object, whose kind and id are the given SQL expressions: a row per
 * direction, origin and other end.
 */
export const linkEntriesSql = (kind: string, id: string) =>
  `SELECT 'outgoing' AS direction, origin, target_kind AS kind, target_id AS id FROM link_end
    WHERE source_kind = ${kind} AND source_id = ${id}
   UNION
   SELECT 'incoming', origin, source_kind, source_id FROM link_end
    WHERE target_kind = ${kind} AND target_id = ${id}`;

/** Where the view link_end finds links, and which columns name their ends. */
const LINK_TABLES: {
  table: string;
  origin: LinkOrigin;
  source: Partial<Record<LinkKind, string>>;
  targets: LinkKind[];
}[] = [
  {
    table: "object_link",
    origin: "manual",
    source: {
      page: "source_page_id",
      task: "source_task_id",
      board: "source_board_id",
    },
    targets: ["page", "task", "board"],
  },
  {
    table: "page_reference",
    origin: "text",
    source: { page: "page_id" },
    targets: ["page", "task", "project", "board"],
  },
  {
    table: "task_reference",
    origin: "description",
    source: { task: "task_id" },
    targets: ["page", "task", "project", "board"],
  },
  {
    table: "board_reference",
    origin: "text",
    source: { board: "board_id" },
    targets: ["page", "task", "project", "teamspace", "board"],
  },
  {
    table: "base_entry_reference",
    origin: "description",
    source: { base_entry: "entry_id" },
    targets: ["page", "task", "project", "board"],
  },
];

/**
 * The rows of linkEntriesSql for an object of a known kind with the id $1. The view has a branch for each pair of
 * kinds, and for every one of them PostgreSQL plans the policies of the table and of both its ends. This reads each
 * table once.
 */
export function linksOfKindSql(kind: LinkKind): string {
  const end = (columns: [string, string][]) =>
    `CASE ${columns.map(([of, column]) => `WHEN l.${column} IS NOT NULL THEN '${of}'`).join(" ")} END AS kind,
     COALESCE(${columns.map(([, column]) => `l.${column}`).join(", ")}) AS id`;
  return LINK_TABLES.flatMap(({ table, origin, source, targets }) => {
    const parts: string[] = [];
    const own = source[kind];
    if (own) {
      parts.push(`SELECT DISTINCT 'outgoing' AS direction, '${origin}' AS origin,
        ${end(targets.map((of) => [of, `target_${of}_id`]))}
       FROM ${table} l WHERE l.${own} = $1`);
    }
    if (targets.includes(kind)) {
      parts.push(`SELECT DISTINCT 'incoming' AS direction, '${origin}' AS origin,
        ${end(Object.entries(source))}
       FROM ${table} l WHERE l.target_${kind}_id = $1`);
    }
    return parts;
  }).join("\n UNION ");
}

/** The other end lies in a personal area, its projects or a base, which are no part of an export of the workspace. */
const PRIVATE_END = `CASE e.kind
  WHEN 'page' THEN EXISTS (SELECT 1 FROM page x WHERE x.id = e.id AND x.place_id IN (${PRIVATE_PLACES}))
  WHEN 'board' THEN EXISTS (SELECT 1 FROM board x WHERE x.id = e.id AND x.place_id IN (${PRIVATE_PLACES}))
  WHEN 'project' THEN e.id IN (${PRIVATE_PLACES})
  WHEN 'teamspace' THEN false
  WHEN 'base_entry' THEN true
  ELSE ${isPrivateTaskSql("e.id")} END`;

/**
 * As linkEntriesSql, without the ends in personal areas and bases, not even those that the actor sees. An export
 * of the own area names every end that the actor sees.
 */
export const exportedLinksSql = (
  kind: string,
  id: string,
  scope: ExportScope = "team",
) =>
  scope === "own"
    ? linkEntriesSql(kind, id)
    : `SELECT * FROM (${linkEntriesSql(kind, id)}) e WHERE NOT (${PRIVATE_END})`;

/** SQL for the number of further links; what is private and names the object is not counted. */
export const exportedHiddenLinksSql = (
  kind: string,
  id: string,
  scope: ExportScope = "team",
) =>
  scope === "own"
    ? `app.count_hidden_links(${kind}, ${id})`
    : `(app.count_hidden_links(${kind}, ${id}) + (
     SELECT count(*) FROM (${linkEntriesSql(kind, id)}) e
      WHERE e.direction = 'outgoing' AND ${PRIVATE_END}))::integer`;

/** What an end of each kind is called, as far as the actor sees it. */
const TITLES: Record<LinkKind, { join: string; id: string; title: string }> = {
  page: {
    join: "page p ON e.kind = 'page' AND p.id = e.id AND p.deleted_at IS NULL",
    id: "p.id",
    title: "p.title",
  },
  task: {
    join: "task t ON e.kind = 'task' AND t.id = e.id AND t.deleted_at IS NULL",
    id: "t.id",
    title: "t.title",
  },
  project: {
    join: "project pr ON e.kind = 'project' AND pr.id = e.id",
    id: "pr.id",
    title: "pr.name",
  },
  board: {
    join: "board b ON e.kind = 'board' AND b.id = e.id AND b.deleted_at IS NULL",
    id: "b.id",
    title: "b.name",
  },
  teamspace: {
    join: "teamspace ts ON e.kind = 'teamspace' AND ts.id = e.id",
    id: "ts.id",
    title: "ts.name",
  },
  base_entry: {
    join: "base_entry be ON e.kind = 'base_entry' AND be.id = e.id",
    id: "be.id",
    title: `(SELECT app.base_entry_name(f.id, f.type, be.doc, f.conversion_id, be.converted) #>> '{}' FROM base_field f
              WHERE f.table_id = be.table_id ORDER BY f.position, f.id LIMIT 1)`,
  },
};

/** The first of these ends with their titles, in the order of a LinkCursor. Joins only the kinds that occur. */
async function selectTitles(
  client: PoolClient,
  ends: LinkCursor[],
  limit: number,
): Promise<Link[]> {
  if (ends.length === 0) return [];
  const kinds = [...new Set(ends.map(({ kind }) => kind))];
  const found = kinds.map((kind) => TITLES[kind]);
  const { rows } = await client.query<Link>(
    `SELECT e.direction, e.origin, e.kind, e.id,
            COALESCE(${found.map(({ title }) => title).join(", ")}, '') AS title,
            ${kinds.includes("task") ? `CASE WHEN t.id IS NOT NULL THEN ${shortIdSql("t.id")} END` : "NULL"} AS "shortId"
       FROM unnest($1::text[], $2::text[], $3::text[], $4::uuid[]) AS e (direction, origin, kind, id)
       ${found.map(({ join }) => `LEFT JOIN ${join}`).join("\n       ")}
      WHERE COALESCE(${found.map((of) => of.id).join(", ")}) IS NOT NULL
      ORDER BY e.direction, e.origin, e.kind, e.id
      LIMIT $5`,
    [
      ends.map(({ direction }) => direction),
      ends.map(({ origin }) => origin),
      ends.map(({ kind }) => kind),
      ends.map(({ id }) => id),
      limit,
    ],
  );
  return rows;
}

export async function selectLinks(
  client: PoolClient,
  kind: LinkKind,
  id: string,
  { limit, after }: { limit: number; after: LinkCursor | null },
): Promise<LinkList> {
  const ends = await client.query<LinkCursor>(
    `SELECT * FROM (${linksOfKindSql(kind)}) e
      WHERE $2::text IS NULL OR (e.direction, e.origin, e.kind, e.id) > ($2, $3, $4, $5::uuid)`,
    [
      id,
      after?.direction ?? null,
      after?.origin ?? null,
      after?.kind ?? null,
      after?.id ?? null,
    ],
  );
  const rows = await selectTitles(client, ends.rows, limit + 1);
  const hidden = await client.query<{ count: number }>(
    "SELECT app.count_hidden_links($1, $2) AS count",
    [kind, id],
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    hidden: hidden.rows[0]!.count,
    next:
      last && rows.length > limit
        ? {
            direction: last.direction,
            origin: last.origin,
            kind: last.kind,
            id: last.id,
          }
        : null,
  };
}

export async function seesObject(
  client: PoolClient,
  kind: LinkKind,
  id: string,
): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const { rows } = await client.query(VISIBLE_SQL[kind], [id]);
  return rows.length === 1;
}

/** Null when the actor does not see the object. */
export function listLinks(
  actor: Actor,
  kind: LinkKind,
  id: string,
  input: { limit: number; after: LinkCursor | null },
): Promise<LinkList | null> {
  return withActingAccount(actor, async (client) =>
    (await seesObject(client, kind, id))
      ? selectLinks(client, kind, id.toLowerCase(), input)
      : null,
  );
}
