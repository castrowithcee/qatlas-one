import type { PoolClient } from "pg";
import type { WorkflowBaseTrigger } from "@/lib/automations/base-rules";
import {
  checkBaseTrigger,
  checkNewEntryValue,
  NO_VALUE,
} from "@/lib/automations/check-base";
import {
  hasOptions,
  type BaseFieldType,
  type FieldValue,
} from "@/lib/fields/value";
import { clientHasPlacePermission } from "@/lib/permissions";
import { personName } from "@/lib/tasks/workflow-steps";
import { readValue } from "@/lib/workflows/data";
import { asFieldValue, plain, takesComparison } from "@/lib/workflows/found";
import {
  Refused,
  selectNamed,
  type AreaHandlers,
  type Found,
  type KnownField,
  type StepHandler,
  type StepRun,
} from "@/lib/workflows/handler";
import { changeBaseEntry, selectEntry } from "./entries";
import {
  comparedAs,
  isMoment,
  loadOptionIds,
  loadShape,
  type ComparedAs,
  type EntryField,
} from "./entry";
import type { NumberFormat } from "./fields";
import { checkConditions } from "./entry-filter";
import { refuseTarget } from "./link-targets";
import { numberText } from "./value-text";
import {
  ENTRY_REFUSALS,
  ENTRY_STEPS,
  requireEditable,
} from "./workflow-entries";

/** Carrying out what bases and their entries bring to workflows, see workflow.ts. */

const VALUES = "values.";

const plainType = (type: BaseFieldType): string => {
  if (hasOptions(type)) return "option";
  if (type === "date" || isMoment(type)) return "date";
  if (type === "checkbox") return "boolean";
  if (["person", "created_by", "updated_by"].includes(type)) return "person";
  // A link or a file is compared by the id of what it leads to.
  if (type === "link" || type === "file") return "option";
  return type === "number" ? "number" : "text";
};

const fieldIn = (fields: EntryField[], path: string) =>
  path.startsWith(VALUES)
    ? fields.find(({ id }) => id === path.slice(VALUES.length).toLowerCase())
    : undefined;

type Row = { baseId: string; tableId: string; version: number; zone: string };
async function selectRow(
  client: PoolClient,
  entryId: string,
): Promise<Row | null> {
  const { rows } = await client.query<Row>(
    `SELECT e.base_id AS "baseId", e.table_id AS "tableId", e.version, app.zone_or_default(b.time_zone) AS zone
       FROM base_entry e JOIN base b ON b.id = e.base_id WHERE e.id = $1`,
    [entryId],
  );
  return rows[0] ?? null;
}

async function readEntry(
  { client }: StepRun,
  id: string,
  path: string,
): Promise<Found> {
  const row = await selectRow(client, id);
  const entry = row && (await selectEntry(client, row.tableId, id));
  if (!entry) throw new Refused("entry_unavailable");
  if (path === "name") {
    const name = entry.name?.trim() ?? "";
    return {
      ...plain("text", name || null),
      text: async () => name || "Ohne Namen",
    };
  }
  const { fields } = await loadShape(client, row.tableId);
  const field = fieldIn(fields, path);
  if (!field) throw new Refused("field_unavailable");
  const as = comparedAs(field);
  const value = entry.values[field.id] ?? null;
  // Something that the account may not see is as good as empty.
  if (!as || value === null) return plain("text", null);
  const found = plain(
    plainType(as.type),
    // Of a lookup or a formula also numbers.
    value as FieldValue,
    row.zone,
  );
  const named =
    entry.links?.[field.id]?.targets ?? entry.files?.[field.id]?.files;
  if (named) {
    const names = named.map(({ name }) => name ?? "");
    // Of very many only the first ones have a name here.
    if ([value].flat().length > names.length) names.push("…");
    return { ...found, text: async () => names.join(", ") };
  }
  if (found.type === "number") {
    return {
      ...found,
      text: async () => {
        const format = await selectFormat(client, field, as.fieldId);
        return [value]
          .flat()
          .map((one) => numberText(one as number, format))
          .join(", ");
      },
    };
  }
  return { ...found, text: textOf(client, as, found) };
}

/** How the numbers of a field read. fieldId: of a lookup the field that it reads. */
async function selectFormat(
  client: PoolClient,
  { result, lookup }: EntryField,
  fieldId: string,
): Promise<NumberFormat | null> {
  const formula = result ?? lookup?.result;
  const type = formula?.kind === "list" ? formula.of : formula;
  if (type?.kind === "number") return type.format;
  const { rows } = await client.query<{
    kind: string | null;
    currency: string | null;
  }>(`SELECT number_format AS kind, currency FROM base_field WHERE id = $1`, [
    fieldId,
  ]);
  return rows[0]?.kind ? (rows[0] as NumberFormat) : null;
}

function textOf(
  client: PoolClient,
  { type, fieldId }: ComparedAs,
  found: Found,
): Found["text"] {
  const values = [found.value].flat();
  if (hasOptions(type)) {
    return async () => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT o.name FROM base_field_option o WHERE o.field_id = $1 AND o.id::text = ANY ($2::text[])
          ORDER BY array_position($2::text[], o.id::text)`,
        [fieldId, values],
      );
      return rows.map(({ name }) => name).join(", ");
    };
  }
  if (found.type !== "person") return found.text;
  return async () => {
    const names: string[] = [];
    for (const id of values) names.push(await personName(client, id as string));
    return names.join(", ");
  };
}

const named = (table: "base" | "base_table") => ({
  name: (client: PoolClient, ids: string[]) =>
    selectNamed(
      client,
      `SELECT id, name AS title${table === "base" ? "" : ', base_id AS "baseId"'} FROM ${table} WHERE id = ANY ($1::uuid[])`,
      ids,
    ),
  async read({ client }: StepRun, id: string): Promise<Found> {
    const { rows } = await client.query<{ name: string }>(
      `SELECT name FROM ${table} WHERE id = $1`,
      [id],
    );
    if (!rows[0]) throw new Refused("object_unavailable");
    return plain("text", rows[0].name);
  },
});

/** Null when the table has no such field. */
async function findField(
  client: PoolClient,
  tableId: string,
  path: string,
): Promise<KnownField | null> {
  const { fields } = await loadShape(client, tableId);
  const field = fieldIn(fields, path);
  if (!field || field.type === "button") return null;
  const as = comparedAs(field);
  return {
    type: as ? plainType(as.type) : "value",
    list: as?.list ?? false,
    refuseObject: (known) => refuseTarget(client, field.id, known),
    async refuse(comparison, values) {
      // Only data: what it is shows when the workflow runs.
      if (values.length === 0) {
        return as &&
          !takesComparison(
            { type: plainType(as.type), list: as.list },
            comparison,
          )
          ? `A field of type ${as.type} has no '${comparison}'.`
          : null;
      }
      const checked = checkConditions(
        [{ fieldId: field.id, comparison, values }],
        fields,
        await loadOptionIds(client, fields, [field.id]),
      );
      return checked.status === "ok" ? null : checked.message;
    },
  };
}

const trigger = (type: WorkflowBaseTrigger["type"]): StepHandler => ({
  knows: (placeId, settings) => {
    const tableId = settings.tableId as string;
    return {
      entry: { placeId, tableId },
      table: { placeId, tableId },
      base: { placeId },
    };
  },
  async check({ client, place }, settings) {
    const checked = await checkBaseTrigger(client, place, {
      type,
      ...settings,
    } as WorkflowBaseTrigger);
    if ("status" in checked) return { message: checked.message };
    const { tableId, field, value, comparison } = checked.ok;
    return {
      ok: {
        tableId,
        ...(field !== null && { fieldId: field }),
        ...(value !== null && {
          ...(type === "entry.field_changed" && { comparison }),
          value: JSON.parse(value) as unknown,
        }),
      },
    };
  },
  async run({ client, occasion, place, zone }, settings) {
    const { rows } = await client.query<{ day: string }>(
      `SELECT to_char($4::timestamptz AT TIME ZONE $5, 'YYYY-MM-DD') AS day FROM base_entry e
        WHERE e.id = $1 AND e.table_id = $2 AND e.base_id = $3`,
      [
        occasion.objectId,
        settings.tableId,
        place.placeId,
        occasion.happenedAt,
        zone,
      ],
    );
    if (!rows[0]) throw new Refused("entry_unavailable");
    return {
      data: {
        entry: { type: "entry", id: occasion.objectId },
        table: { type: "table", id: settings.tableId as string },
        base: { type: "base", id: place.placeId },
        day: rows[0].day,
      },
    };
  },
});

const SET_FIELD: StepHandler = {
  async check({ client, place }, settings, known) {
    const { placeId, tableId } = known(settings.entry);
    // Nobody can tell yet of which table the entry will be.
    if (placeId === undefined || tableId === undefined) return { ok: settings };
    const editable = await client.query<{ refusal: string | null }>(
      "SELECT app.base_refusal($1) AS refusal",
      [placeId],
    );
    if (
      !(await clientHasPlacePermission(
        client,
        "base",
        placeId,
        "project.edit",
      )) ||
      editable.rows[0]!.refusal === "restricted"
    ) {
      return { message: "Only an entry that you may edit." };
    }
    const value = readValue(settings.value);
    const isLiteral = value !== null && "literal" in value;
    const checked = await checkNewEntryValue(
      client,
      place.workspaceId,
      tableId,
      settings.fieldId as string,
      // Of data only the field can be checked.
      isLiteral ? value.literal : undefined,
    );
    if ("ok" in checked) return { ok: { ...settings, ...checked.ok } };
    return !isLiteral && checked.message === NO_VALUE
      ? { ok: settings }
      : checked;
  },
  async run({ client, actor, object, value }, settings) {
    const { id } = await object(settings.entry);
    // Based on the version as it is, the change can only meet one that is made at the same time.
    const row = await selectRow(client, id);
    if (!row) throw new Refused("entry_unavailable");
    await requireEditable(client);
    const { baseId, tableId, version } = row;
    const fieldId = (settings.fieldId as string).toLowerCase();
    const given = await value(settings.value);
    let next: unknown;
    if ("literal" in given) next = given.literal;
    else {
      const { rows } = await client.query<{ type: BaseFieldType }>(
        "SELECT type FROM base_field WHERE id = $1",
        [fieldId],
      );
      if (!rows[0]) throw new Refused("field_unavailable");
      next = await asFieldValue(given, rows[0].type);
    }
    const written = await changeBaseEntry(actor, baseId, tableId, id, {
      version,
      values: { [fieldId]: next },
    });
    if (written.status === "changed") {
      return written.entry.version === version ? { nothing: "unchanged" } : {};
    }
    const reason = ENTRY_REFUSALS[written.status];
    throw reason
      ? new Refused(reason)
      : new Error(`Unexpected: ${written.status}`);
  },
};

export const BASE_HANDLERS: AreaHandlers = {
  objects: {
    entry: {
      // The title is empty when it has no name.
      name: (client, ids) =>
        selectNamed(
          client,
          `SELECT e.id, e.base_id AS "baseId", e.table_id AS "tableId", COALESCE((
                    SELECT app.base_entry_name(f.id, f.type, e.doc) #>> '{}' FROM base_field f
                     WHERE f.table_id = e.table_id ORDER BY f.position, f.id LIMIT 1), '') AS title
             FROM base_entry e WHERE e.id = ANY ($1::uuid[])`,
          ids,
        ),
      read: readEntry,
      find: async ({ client }, { tableId }, field) =>
        tableId === undefined ? undefined : findField(client, tableId, field),
    },
    table: named("base_table"),
    base: named("base"),
  },
  steps: {
    "entry.created": trigger("entry.created"),
    "entry.changed": trigger("entry.changed"),
    "entry.field_changed": trigger("entry.field_changed"),
    "entry.choice_changed": trigger("entry.choice_changed"),
    "entry.date_reached": trigger("entry.date_reached"),
    "entry.button_pressed": trigger("entry.button_pressed"),
    "entry.form_submitted": trigger("entry.form_submitted"),
    "entry.set_field": SET_FIELD,
    ...ENTRY_STEPS,
  },
};
