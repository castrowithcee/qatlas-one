import type { PoolClient } from "pg";
import { checkNewValue } from "@/lib/bases/entries";
import {
  comparedAs,
  isMoment,
  loadOptionIds,
  loadShape,
  type EntryField,
} from "@/lib/bases/entry";
import { checkConditions } from "@/lib/bases/entry-filter";
import { hasOptions, holdsNoValue, isComputed } from "@/lib/fields/value";
import {
  BASE_PLACEHOLDERS,
  type BaseAutomationAction,
  type WorkflowBaseTrigger,
} from "./base-rules";
import {
  checkNewTask,
  checkWebhookCall,
  invalid,
  NO_WEBHOOK,
  seesPlace,
  toResult,
  type Checked,
  type InvalidAutomation,
  type Place,
  type StoredTrigger,
} from "./check";
import { isId } from "./rules";

/** Checks what somebody wants a rule of a base to be, with the rights of the acting account. */

export const NO_VALUE = "The value is missing.";
const NO_TABLE = "Not a table of this base.";
const NO_FIELD = "Not a field of this table that a rule can use here.";

const isList = ({ type }: EntryField) => type === "link" || type === "file";

/** The fields of a table of the base, null when it has none like that. */
async function loadFields(
  client: PoolClient,
  baseId: string,
  tableId: string,
): Promise<EntryField[] | null> {
  if (!isId(tableId)) return null;
  const { rowCount } = await client.query(
    "SELECT 1 FROM base_table WHERE id = $1 AND base_id = $2",
    [tableId, baseId],
  );
  return rowCount === 1 ? (await loadShape(client, tableId)).fields : null;
}

const fieldIn = (fields: EntryField[], id: string) =>
  fields.find((field) => field.id === id.toLowerCase());

/** Whether the value of the field is in the entry, so that a change of it can be noticed. */
const isWatched = (field: EntryField) =>
  field.type === "formula"
    ? field.kept === true && Boolean(field.result)
    : !isComputed(field.type) && !holdsNoValue(field.type);

async function readTrigger(
  client: PoolClient,
  { placeId }: Place,
  trigger: WorkflowBaseTrigger,
): Promise<Checked<StoredTrigger>> {
  const fields = await loadFields(client, placeId, trigger.tableId);
  if (!fields) return { message: NO_TABLE };
  const stored = {
    type: trigger.type,
    tableId: trigger.tableId.toLowerCase(),
    field: null,
    comparison: null,
    value: null,
  };
  if (
    trigger.type === "entry.created" ||
    trigger.type === "entry.changed" ||
    trigger.type === "entry.form_submitted"
  ) {
    return { ok: stored };
  }
  const { type } = trigger;
  const field = fieldIn(fields, trigger.fieldId);
  if (type === "entry.button_pressed") {
    return field?.type === "button"
      ? { ok: { ...stored, field: field.id } }
      : { message: "Not a button of this table." };
  }
  if (!field || !isWatched(field)) return { message: NO_FIELD };
  const as = comparedAs(field)!;
  if (type === "entry.date_reached") {
    return as.type === "date" && !as.list
      ? { ok: { ...stored, field: field.id } }
      : { message: "Not a field with a day." };
  }
  if (type === "entry.choice_changed" && !hasOptions(field.type)) {
    return { message: "Not a field with options." };
  }
  const comparison =
    (type === "entry.field_changed" && trigger.comparison) || "eq";
  if (trigger.value === undefined) {
    return comparison === "eq"
      ? { ok: { ...stored, field: field.id } }
      : { message: `'${comparison}' needs a value.` };
  }
  if (isMoment(as.type)) {
    return { message: "A change of this field cannot be limited to a value." };
  }
  const checked = checkConditions(
    [{ fieldId: field.id, comparison, values: [trigger.value] }],
    fields,
    await loadOptionIds(client, fields, [field.id]),
  );
  if (checked.status !== "ok") return { message: checked.message };
  const value = checked.conditions[0]!.values[0]!;
  // Otherwise the workflow would tell when something is linked that the account does not see.
  if (
    field.type === "link" &&
    value !== null &&
    !(await seesTarget(client, field.id, value as string))
  ) {
    return { message: "Only what the field can link to and you can see." };
  }
  return {
    ok: {
      ...stored,
      field: field.id,
      comparison,
      value: JSON.stringify(value),
    },
  };
}

/** Whether the acting account sees something with this id where the link field leads to, from either of its ends. */
async function seesTarget(
  client: PoolClient,
  fieldId: string,
  id: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM base_link l WHERE $1 IN (l.field_id, l.target_field_id) AND CASE l.target_kind
       WHEN 'task' THEN EXISTS (SELECT 1 FROM task t WHERE t.id = $2 AND t.deleted_at IS NULL)
       WHEN 'project' THEN EXISTS (SELECT 1 FROM project p WHERE p.id = $2)
       WHEN 'page' THEN EXISTS (SELECT 1 FROM page p WHERE p.id = $2)
       ELSE EXISTS (SELECT 1 FROM base_entry e WHERE e.id = $2
              AND e.table_id = CASE WHEN l.field_id = $1 THEN l.target_table_id ELSE l.table_id END) END`,
    [fieldId, id],
  );
  return rowCount! > 0;
}

async function readAction(
  client: PoolClient,
  place: Place,
  tableId: string,
  action: BaseAutomationAction,
): Promise<Checked<BaseAutomationAction>> {
  if (action.type === "create_task") {
    return checkNewTask(client, place, action, BASE_PLACEHOLDERS);
  }
  if (action.type === "call_webhook") {
    return checkWebhookCall(client, place, action, "base");
  }
  if (action.type === "notify" && "accountId" in action) {
    const { type, accountId } = action;
    return (await seesPlace(client, place, accountId))
      ? { ok: { type, accountId: accountId.toLowerCase() } }
      : { message: "Only an account that sees this base." };
  }
  if (action.type === "notify") {
    const { fields } = await loadShape(client, tableId);
    const field = fieldIn(fields, action.fieldId);
    return field?.type === "person"
      ? { ok: { type: action.type, fieldId: field.id } }
      : { message: "Not a field with a person." };
  }
  const checked = await checkNewEntryValue(
    client,
    place.workspaceId,
    tableId,
    action.fieldId,
    action.value,
  );
  return "message" in checked
    ? checked
    : { ok: { type: action.type, ...checked.ok } };
}

/** A field of the table and what it is set to, both in their normal form. */
export async function checkNewEntryValue(
  client: PoolClient,
  workspaceId: string,
  tableId: string,
  fieldId: string,
  value: unknown,
): Promise<Checked<{ fieldId: string; value: unknown }>> {
  const { fields } = await loadShape(client, tableId);
  const field = fieldIn(fields, fieldId);
  if (
    !field ||
    isComputed(field.type) ||
    holdsNoValue(field.type) ||
    isList(field)
  ) {
    return { message: "Not a field of this table that a rule can set." };
  }
  if (value === undefined) return { message: NO_VALUE };
  const checked = await checkNewValue(
    client,
    workspaceId,
    tableId,
    field.id,
    value,
  );
  return checked.ok
    ? { ok: { fieldId: field.id, value: checked.value } }
    : { message: checked.message };
}

export const checkBaseTrigger = async (
  client: PoolClient,
  place: Place,
  trigger: WorkflowBaseTrigger,
) => toResult("trigger", await readTrigger(client, place, trigger));

/** The table is the one of the trigger. */
export const checkBaseAction = async (
  client: PoolClient,
  place: Place,
  { tableId }: StoredTrigger,
  action: BaseAutomationAction,
) => toResult("action", await readAction(client, place, tableId!, action));

/** As checkReach for a rule of a project. */
export async function checkBaseReach(
  client: PoolClient,
  { placeId }: Place,
  trigger: StoredTrigger,
  action: BaseAutomationAction,
): Promise<InvalidAutomation | null> {
  const fault = async (tried: object) => {
    const { rows } = await client.query<{ fault: string | null }>(
      "SELECT app.own_automation_fault($1::jsonb) AS fault",
      [
        JSON.stringify({
          place_id: placeId,
          table_id: trigger.tableId,
          trigger_type: trigger.type,
          trigger_field: trigger.field,
          trigger_comparison: trigger.comparison,
          action: tried,
        }),
      ],
    );
    return rows[0]!.fault;
  };
  switch (await fault(action)) {
    case null:
      return null;
    case "field_unavailable":
      return invalid((await fault({})) ? "trigger" : "action", NO_FIELD);
    case "webhook_unavailable":
      return invalid("action", NO_WEBHOOK);
    default:
      return invalid(
        "action",
        "You may not create tasks in the project the rule names.",
      );
  }
}
