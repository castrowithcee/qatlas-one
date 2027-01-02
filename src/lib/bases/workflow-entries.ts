import type { PoolClient } from "pg";
import type { BaseFailureReason } from "@/lib/automations/base-rules";
import type { Checked } from "@/lib/automations/check";
import type { FailureReason } from "@/lib/automations/rules";
import {
  holdsNoValue,
  isComputed,
  type BaseFieldType,
} from "@/lib/fields/value";
import { filterSchema, sortSchema, valuesSchema } from "@/lib/workflows/check";
import { readValue } from "@/lib/workflows/data";
import { isPlain } from "@/lib/workflows/directory";
import { asFieldValue } from "@/lib/workflows/found";
import {
  Refused,
  type Found,
  type Known,
  type Reference,
  type Settings,
  type StepFailure,
  type StepHandler,
  type StepRun,
} from "@/lib/workflows/handler";
import { NOTHING_FOUND } from "@/lib/workflows/reasons";
import {
  checkValues,
  createBaseEntry,
  loadRules,
  writeBaseEntries,
} from "./entries";
import { comparedAs, loadOptionIds, loadShape, type EntryField } from "./entry";
import {
  checkConditions,
  comparisonsOf,
  type BaseCondition,
} from "./entry-filter";
import { listBaseEntries, pickFields } from "./entry-query";
import { deleteBaseEntries } from "./entry-trash";
import { refuseTarget, seesFiles, seesTargets } from "./link-targets";
import { MAX_WRITTEN_ENTRIES } from "./rules";

/**
 * The steps of workflows that search entries of any table of the workspace and write them. Each goes through the
 * operations that people use, so the rights of the acting account, its token and the protection of a base hold here
 * as well. A step writes many entries in a few statements, and when one is refused, the step fails and all of it goes
 * back.
 */

const NO_TABLE = "Not a table of this workspace that you see.";
const NO_FIELD = "Not a field of this table.";
const NOT_EDITABLE = "Only entries that you may edit.";

/** What became of entries that could not be written. What is not foreseen is tried again. */
export const ENTRY_REFUSALS: Partial<
  Record<string, FailureReason | BaseFailureReason>
> = {
  not_found: "not_editable",
  forbidden: "not_editable",
  archived: "not_editable",
  restricted: "not_editable",
  locked: "base_locked",
  invalid_value: "value_unavailable",
  no_entry: "entry_unavailable",
};
const refusal = (status: string): Error => {
  const reason = ENTRY_REFUSALS[status];
  return reason ? new Refused(reason) : new Error(`Unexpected: ${status}`);
};

const inTable = (fields: EntryField[], id: string) =>
  fields.find((field) => field.id === id.toLowerCase());
const isObject = ({ type }: Known) => type !== undefined && !isPlain(type);

/** The base of a table that the acting account sees, null for any other. */
export async function selectBaseOf(
  client: PoolClient,
  tableId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ baseId: string }>(
    `SELECT base_id AS "baseId" FROM base_table WHERE id = $1`,
    [tableId],
  );
  return rows[0]?.baseId ?? null;
}

/** Why the acting account may not change entries of the table, null when it may. */
async function refuseWriting(
  client: PoolClient,
  workspaceId: string,
  tableId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ isOpen: boolean }>(
    `SELECT b.archived_at IS NULL AND app.base_refusal(b.id) IS DISTINCT FROM 'restricted'
            AND app.has_place_permission(b.id, 'project.edit') AS "isOpen"
       FROM base_table t JOIN base b ON b.id = t.base_id WHERE t.id = $1 AND b.workspace_id = $2`,
    [tableId, workspaceId],
  );
  return !rows[0] ? NO_TABLE : rows[0].isOpen ? null : NOT_EDITABLE;
}

/** Refuses when the token that the workflow was published with may not edit in bases any more. */
export async function requireEditable(client: PoolClient): Promise<void> {
  const { rows } = await client.query<{ may: boolean }>(
    "SELECT app.may_edit_bases() AS may",
  );
  if (!rows[0]!.may) throw new Refused("not_editable");
}

/** What is given for one field as the field takes it. */
async function valueFor(
  run: StepRun,
  raw: unknown,
  type: BaseFieldType,
): Promise<unknown> {
  const given = await run.value(raw);
  return "literal" in given ? given.literal : asFieldValue(given, type);
}

async function newValues(
  run: StepRun,
  tableId: string,
  raw: unknown,
): Promise<Record<string, unknown>> {
  const { fields } = await loadShape(run.client, tableId);
  const values: Record<string, unknown> = {};
  for (const { field, value } of valuesSchema.parse(raw ?? [])) {
    const known = inTable(fields, field);
    if (!known) throw new Refused("field_unavailable");
    values[known.id] = await valueFor(run, value, known.type);
  }
  return values;
}

/** Fields of a table with what they are set to, in their normal form. isNew: of an entry that is to be created. */
async function checkNewValues(
  client: PoolClient,
  workspaceId: string,
  tableId: string,
  raw: unknown,
  known: (data: unknown) => Known,
  isNew: boolean,
): Promise<Checked<{ field: string; value: unknown }[]>> {
  const values = valuesSchema
    .parse(raw ?? [])
    .map(({ field, value }) => ({ field: field.toLowerCase(), value }));
  const fixed: Record<string, unknown> = {};
  const fromData = new Map<string, string | null>();
  for (const { field, value } of values) {
    const given = readValue(value)!;
    if ("literal" in given) fixed[field] = given.literal;
    else fromData.set(field, "data" in given ? given.data : null);
  }
  const rules = await loadRules(client, workspaceId, tableId, [
    { values: fixed },
  ]);
  for (const [id, data] of fromData) {
    const field = rules.fields.get(id);
    if (!field) return { message: NO_FIELD };
    if (isComputed(field.type) || holdsNoValue(field.type)) {
      return { message: "This field cannot be written." };
    }
    const object = known(data);
    const refused = isObject(object)
      ? await refuseTarget(client, id, object)
      : null;
    if (refused) return { message: refused };
  }
  const left = isNew
    ? [...rules.fields.keys()].filter((id) => !fromData.has(id))
    : Object.keys(fixed);
  const checked = checkValues(only(rules, left), fixed);
  if (checked.status !== "ok") {
    return {
      message: "message" in checked ? checked.message : checked.status,
    };
  }
  const refused = await refuseHidden(client, checked);
  if (refused) return { message: refused };
  const normal = { ...checked.values, ...checked.links, ...checked.files };
  return {
    ok: values.map(({ field, value }) => ({
      field,
      value: field in fixed ? (normal[field] ?? null) : value,
    })),
  };
}

const only = <Rules extends { fields: Map<string, unknown> }>(
  rules: Rules,
  ids: string[],
): Rules => ({
  ...rules,
  fields: new Map(
    ids.flatMap((id) => {
      const field = rules.fields.get(id);
      return field ? [[id, field]] : [];
    }),
  ),
});

/** Whether one of the fixed links or files is out of sight. */
async function refuseHidden(
  client: PoolClient,
  {
    links,
    files,
  }: { links: Record<string, string[]>; files: Record<string, string[]> },
): Promise<string | null> {
  for (const [fieldId, ids] of Object.entries(links)) {
    if (!(await seesTargets(client, fieldId, ids))) {
      return "Only what the field can link to and you can see.";
    }
  }
  return (await seesFiles(client, Object.values(files).flat()))
    ? null
    : "Only files that you can see.";
}

/** The conditions in their normal form. */
async function checkFilter(
  client: PoolClient,
  fields: EntryField[],
  raw: unknown,
  known: (data: unknown) => Known,
): Promise<Checked<unknown[]>> {
  const conditions: unknown[] = [];
  for (const { field: id, comparison, values } of filterSchema.parse(
    raw ?? [],
  )) {
    const field = inTable(fields, id);
    if (!field) return { message: NO_FIELD };
    const given = values.map((value) => readValue(value)!);
    const literals = given.flatMap((one) =>
      "literal" in one ? [one.literal] : [],
    );
    const as = comparedAs(field);
    if (!comparisonsOf(as).includes(comparison)) {
      return { message: `This field has no '${comparison}'.` };
    }
    // Null stands in when there is only data, and tells a field without a value.
    const tried = checkConditions(
      [
        literals.length > 0
          ? { fieldId: id, comparison, values: literals }
          : { fieldId: id, comparison: "eq", values: [null] },
      ],
      fields,
      await loadOptionIds(client, fields, [id]),
    );
    if (tried.status !== "ok") return { message: tried.message };
    // Nothing tells what is fixed for a field that reads something hidden.
    const fixed = as ? [...tried.conditions[0]!.values] : literals;
    for (const one of given) {
      const object = "data" in one ? known(one.data) : {};
      const refused = isObject(object)
        ? await refuseTarget(client, field.id, object)
        : as?.type === "file" && !("literal" in one)
          ? "A field with files takes only null, which stands for no file."
          : null;
      if (refused) return { message: refused };
    }
    conditions.push({
      ...{ field: field.id, comparison },
      values: values.map((value, at) =>
        "literal" in given[at]! ? (fixed.shift() ?? null) : value,
      ),
    });
  }
  return { ok: conditions };
}

const TEXTS: readonly BaseFieldType[] = ["text", "long_text", "url", "email"];

/** What a field of this type is compared with, by data. What is empty is nothing that it could be like. */
async function wantedValues(
  found: Found,
  type: BaseFieldType,
): Promise<unknown[]> {
  if (found.value === null) return [];
  const values = [found.value].flat();
  if (TEXTS.includes(type)) {
    const texts =
      found.type === "text" ? values.map(String) : [await found.text()];
    return texts.filter((text) => text.trim() !== "");
  }
  return type === "date"
    ? Promise.all(
        values.map((value) => asFieldValue({ ...found, value }, "date")),
      )
    : values;
}

/** The conditions with the data of this run. Null when no entry can meet them. */
async function readFilter(
  run: StepRun,
  fields: EntryField[],
  { filter, match }: Settings,
): Promise<BaseCondition[] | null> {
  const isAll = match !== "any";
  const conditions: BaseCondition[] = [];
  let isMissed = false;
  for (const { field: id, comparison, values } of filterSchema.parse(
    filter ?? [],
  )) {
    const field = inTable(fields, id);
    if (!field) throw new Refused("field_unavailable");
    const type = comparedAs(field)?.type;
    const wanted: unknown[] = [];
    for (const raw of values) {
      const given = await run.value(raw);
      if ("literal" in given) wanted.push(given.literal);
      else if (type) wanted.push(...(await wantedValues(given, type)));
    }
    if (wanted.length > 0) {
      conditions.push({ fieldId: field.id, comparison, values: wanted });
    } else if (comparison !== "ne") {
      if (isAll) return null;
      isMissed = true;
    } else if (!isAll) {
      // Each entry is none of nothing.
      return [];
    }
  }
  return isMissed && conditions.length === 0 ? null : conditions;
}

const SEARCH: StepHandler = {
  knows: async (_, { tableId }, client) => {
    const placeId = await selectBaseOf(client, tableId as string);
    return {
      entries: { tableId: tableId as string, ...(placeId && { placeId }) },
    };
  },
  async check({ client, place }, settings, known) {
    const tableId = (settings.tableId as string).toLowerCase();
    const { rowCount } = await client.query(
      "SELECT 1 FROM base_table WHERE id = $1 AND workspace_id = $2",
      [tableId, place.workspaceId],
    );
    if (rowCount !== 1) return { message: NO_TABLE };
    const { fields } = await loadShape(client, tableId);
    const filter = await checkFilter(client, fields, settings.filter, known);
    if ("message" in filter) return filter;
    const sort = sortSchema
      .parse(settings.sort ?? [])
      .map((one) => ({ ...one, field: one.field.toLowerCase() }));
    const order = pickFields(
      fields,
      sort.map(({ field }) => field),
      "sort",
    );
    if ("status" in order) return { message: order.message };
    return {
      ok: {
        ...{ ...settings, tableId },
        ...(settings.filter !== undefined && { filter: filter.ok }),
        ...(settings.sort !== undefined && { sort }),
      },
    };
  },
  async run(run, settings) {
    const { client, actor, limits } = run;
    const tableId = settings.tableId as string;
    const baseId = await selectBaseOf(client, tableId);
    if (!baseId) throw new Refused("table_unavailable");
    const { fields } = await loadShape(client, tableId);
    const sort = sortSchema.parse(settings.sort ?? []);
    if (sort.some(({ field }) => !inTable(fields, field))) {
      throw new Refused("field_unavailable");
    }
    const conditions = await readFilter(run, fields, settings);
    const found =
      conditions &&
      (await listBaseEntries(actor, baseId, tableId, {
        filter: {
          match: settings.match === "any" ? "any" : "all",
          conditions,
        },
        sort: sort.map(({ field, descending = false }) => ({
          ...{ fieldId: field, descending },
        })),
        // Only which ones they are: later steps read them anew.
        ...{ fieldIds: [], limit: limits.passes, after: null },
      }));
    if (found && found.status !== "ok") {
      const reasons: Record<typeof found.status, StepFailure> = {
        not_found: "table_unavailable",
        too_slow: "search_too_slow",
        invalid: "value_unavailable",
      };
      throw new Refused(reasons[found.status]);
    }
    const entries = (found?.items ?? []).map(({ id }): Reference => ({
      type: "entry",
      id,
    }));
    return {
      data: {
        ...{ entries, count: entries.length },
        more: Boolean(found?.next),
      },
      ...(entries.length === 0 && { nothing: NOTHING_FOUND }),
    };
  },
};

const CREATE: StepHandler = {
  knows: async (_, { tableId }, client) => {
    const placeId = await selectBaseOf(client, tableId as string);
    return {
      entry: { tableId: tableId as string, ...(placeId && { placeId }) },
    };
  },
  async check({ client, place: { workspaceId } }, settings, known) {
    const tableId = (settings.tableId as string).toLowerCase();
    const refused = await refuseWriting(client, workspaceId, tableId);
    if (refused) return { message: refused };
    const values = await checkNewValues(
      ...([client, workspaceId, tableId, settings.values] as const),
      ...([known, true] as const),
    );
    return "message" in values
      ? values
      : {
          ok: {
            ...{ ...settings, tableId },
            ...(settings.values !== undefined && { values: values.ok }),
          },
        };
  },
  async run(run, settings) {
    const tableId = settings.tableId as string;
    const baseId = await selectBaseOf(run.client, tableId);
    if (!baseId) throw new Refused("table_unavailable");
    await requireEditable(run.client);
    const values = await newValues(run, tableId, settings.values);
    const made = await createBaseEntry(run.actor, baseId, tableId, { values });
    if (made.status === "created") {
      return { data: { entry: { type: "entry", id: made.entry.id } } };
    }
    throw made.status === "not_found" || made.status === "archived"
      ? new Refused("table_unavailable")
      : refusal(made.status);
  },
};

/** The table of the entries, when it is known already, and whether they can be changed. */
async function checkEntries(
  client: PoolClient,
  workspaceId: string,
  { tableId }: Known,
): Promise<{ tableId: string | undefined } | { message: string }> {
  const refused =
    tableId === undefined
      ? null
      : await refuseWriting(client, workspaceId, tableId);
  return refused ? { message: refused } : { tableId };
}

type Part = {
  baseId: string;
  tableId: string;
  /** As they are now: what was written before can have changed them. */
  entries: { id: string; version: number }[];
};
/** Goes through the entries of the setting, as many at once as one call writes. False when there are none. */
async function inParts(
  { client, objects }: StepRun,
  raw: unknown,
  write: (part: Part) => Promise<void>,
): Promise<boolean> {
  const ids = [...new Set((await objects(raw)).map(({ id }) => id))];
  if (ids.length === 0) return false;
  const { rows } = await client.query<{
    id: string;
    baseId: string;
    tableId: string;
  }>(
    `SELECT id, base_id AS "baseId", table_id AS "tableId" FROM base_entry WHERE id = ANY ($1::uuid[])`,
    [ids],
  );
  if (rows.length < ids.length) throw new Refused("entry_unavailable");
  await requireEditable(client);
  for (const [tableId, its] of Map.groupBy(rows, (row) => row.tableId)) {
    for (let at = 0; at < its.length; at += MAX_WRITTEN_ENTRIES) {
      const { rows: entries } = await client.query<Part["entries"][number]>(
        "SELECT id, version FROM base_entry WHERE id = ANY ($1::uuid[])",
        [its.slice(at, at + MAX_WRITTEN_ENTRIES).map(({ id }) => id)],
      );
      await write({ baseId: its[0]!.baseId, tableId, entries });
    }
  }
  return true;
}

/** Writes the values into each of them. Returns whether that has changed anything. */
async function writeAll(
  { actor }: StepRun,
  { baseId, tableId }: Part,
  changes: { id: string; version: number; values: Record<string, unknown> }[],
): Promise<boolean> {
  const written = await writeBaseEntries(actor, baseId, tableId, changes);
  if (written.status !== "written") throw refusal(written.status);
  const refused = written.results.find((result) => !("id" in result));
  if (refused) throw refusal(refused.status);
  return written.results.some(
    (result, at) =>
      "version" in result && result.version !== changes[at]!.version,
  );
}

const CHANGE: StepHandler = {
  async check({ client, place: { workspaceId } }, settings, known) {
    const of = await checkEntries(client, workspaceId, known(settings.entries));
    if ("message" in of) return of;
    if (of.tableId === undefined) return { ok: settings };
    const values = await checkNewValues(
      ...([client, workspaceId, of.tableId, settings.values] as const),
      ...([known, false] as const),
    );
    return "message" in values
      ? values
      : { ok: { ...settings, values: values.ok } };
  },
  async run(run, settings) {
    const values = new Map<string, Record<string, unknown>>();
    let isChanged = false;
    const isAny = await inParts(run, settings.entries, async (part) => {
      const { tableId, entries } = part;
      if (!values.has(tableId)) {
        values.set(tableId, await newValues(run, tableId, settings.values));
      }
      const its = values.get(tableId)!;
      const changes = entries.map((entry) => ({ ...entry, values: its }));
      if (await writeAll(run, part, changes)) isChanged = true;
    });
    return isChanged ? {} : { nothing: isAny ? "unchanged" : NOTHING_FOUND };
  },
};

const LINK: StepHandler = {
  async check({ client, place: { workspaceId } }, settings, known) {
    const of = await checkEntries(client, workspaceId, known(settings.entries));
    if ("message" in of) return of;
    if (of.tableId === undefined) return { ok: settings };
    const { fields } = await loadShape(client, of.tableId);
    const field = inTable(fields, settings.fieldId as string);
    if (field?.type !== "link") {
      return { message: "Not a field with links of this table." };
    }
    const targets = await checkNewValues(
      ...([client, workspaceId, of.tableId] as const),
      ...([[{ field: field.id, value: settings.targets }], known] as const),
      false,
    );
    return "message" in targets
      ? targets
      : {
          ok: {
            ...{ ...settings, fieldId: field.id },
            targets: targets.ok[0]!.value,
          },
        };
  },
  async run(run, settings) {
    const fieldId = (settings.fieldId as string).toLowerCase();
    const given = await valueFor(run, settings.targets, "link");
    const targets = new Set(
      [given ?? []].flat().map((id) => String(id).toLowerCase()),
    );
    let isChanged = false;
    const isAny = await inParts(run, settings.entries, async (part) => {
      const { tableId, entries } = part;
      const { fields } = await loadShape(run.client, tableId);
      if (inTable(fields, fieldId)?.type !== "link") {
        throw new Refused("field_unavailable");
      }
      const { rows } = await run.client.query<{ id: string; ids: string[] }>(
        "SELECT entry_id AS id, targets AS ids FROM app.base_entry_links($1, $2::uuid[], $3::uuid[], 0)",
        [tableId, entries.map(({ id }) => id), [fieldId]],
      );
      const linked = new Map(rows.map(({ id, ids }) => [id, ids]));
      const changes = entries.flatMap((entry) => {
        const before = linked.get(entry.id) ?? [];
        const next =
          settings.mode === "add"
            ? [...new Set([...before, ...targets])]
            : before.filter((id) => !targets.has(id));
        return next.length === before.length
          ? []
          : [{ ...entry, values: { [fieldId]: next } }];
      });
      if (changes.length > 0 && (await writeAll(run, part, changes))) {
        isChanged = true;
      }
    });
    return isChanged ? {} : { nothing: isAny ? "unchanged" : NOTHING_FOUND };
  },
};

/** False for a token without that right, also for the one that the workflow was published with. */
async function mayDelete(client: PoolClient): Promise<boolean> {
  const { rows } = await client.query<{ may: boolean }>(
    "SELECT app.may_delete() AS may",
  );
  return rows[0]!.may;
}

const DELETE: StepHandler = {
  async check({ client, place: { workspaceId } }, settings, known) {
    if (!(await mayDelete(client))) {
      return { message: "The token may not delete." };
    }
    const of = await checkEntries(client, workspaceId, known(settings.entries));
    return "message" in of ? of : { ok: settings };
  },
  async run(run, { entries }) {
    if (!(await mayDelete(run.client))) throw new Refused("not_editable");
    const isAny = await inParts(run, entries, async (part) => {
      const { baseId, tableId, entries } = part;
      const deleted = await deleteBaseEntries(
        ...([run.actor, baseId, tableId, entries] as const),
      );
      if (deleted.status !== "written") throw refusal(deleted.status);
      const refused = deleted.results.find(
        ({ status }) => status !== "deleted",
      );
      if (refused) throw refusal(refused.status);
    });
    return isAny ? {} : { nothing: NOTHING_FOUND };
  },
};

export const ENTRY_STEPS = {
  "entry.search": SEARCH,
  "entry.create": CREATE,
  "entry.change": CHANGE,
  "entry.link": LINK,
  "entry.delete": DELETE,
};
