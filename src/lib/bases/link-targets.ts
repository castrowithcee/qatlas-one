import type { PoolClient } from "pg";

/** What a link field of either end can lead to, for who names a target before it is written. */

/** Whether the acting account sees all of these where the link field leads to, from either of its ends. */
export async function seesTargets(
  client: PoolClient,
  fieldId: string,
  ids: string[],
): Promise<boolean> {
  const { rows } = await client.query<{ all: boolean }>(
    `SELECT COALESCE(bool_and(EXISTS (
       SELECT 1 FROM base_link l WHERE $1 IN (l.field_id, l.target_field_id) AND CASE l.target_kind
         WHEN 'task' THEN EXISTS (SELECT 1 FROM task t WHERE t.id = i.id AND t.deleted_at IS NULL)
         WHEN 'project' THEN EXISTS (SELECT 1 FROM project p WHERE p.id = i.id)
         WHEN 'page' THEN EXISTS (SELECT 1 FROM page p WHERE p.id = i.id)
         ELSE EXISTS (SELECT 1 FROM base_entry e WHERE e.id = i.id
                AND e.table_id = CASE WHEN l.field_id = $1 THEN l.target_table_id ELSE l.table_id END) END)), true) AS "all"
       FROM unnest($2::uuid[]) i (id)`,
    [fieldId, ids],
  );
  return rows[0]!.all;
}

/** Why the field cannot lead to an object of this type, of an entry also for its table. Null when it can. */
export async function refuseTarget(
  client: PoolClient,
  fieldId: string,
  { type, tableId }: { type?: string; tableId?: string },
): Promise<string | null> {
  const { rows } = await client.query<{ type: string; tableId: string | null }>(
    `SELECT l.target_kind AS type, CASE WHEN l.field_id = $1 THEN l.target_table_id ELSE l.table_id END AS "tableId"
       FROM base_link l WHERE $1 IN (l.field_id, l.target_field_id)`,
    [fieldId],
  );
  const target = rows[0];
  if (!target) return "Only a field with links leads to an object.";
  return target.type === type &&
    (type !== "entry" ||
      tableId === undefined ||
      tableId.toLowerCase() === target.tableId)
    ? null
    : "The field does not link to objects like that.";
}

/** Whether the acting account sees all of these files. */
export async function seesFiles(
  client: PoolClient,
  ids: string[],
): Promise<boolean> {
  if (ids.length === 0) return true;
  const { rowCount } = await client.query(
    "SELECT 1 FROM file WHERE id = ANY ($1::uuid[]) AND deleted_at IS NULL",
    [ids],
  );
  return rowCount === new Set(ids).size;
}
