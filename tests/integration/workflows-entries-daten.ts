import { expect } from "vitest";
import type { Actor } from "@/lib/auth/actor";
import { createBase, getBaseEntry, type BaseEntry } from "@/lib/bases";
import type { WorkflowState } from "@/lib/workflows/operations";
import type { Workflow } from "@/lib/workflows/schema";
import { got, type Table } from "./bases-papierkorb-daten";
import { addField, newTable } from "./bases-persoenlich-daten";
import { admin, ids, role, sql, ws } from "./persoenlicher-bereich-daten";
import {
  addWine,
  base,
  flow,
  member,
  publish,
  steps,
  wines,
  work,
} from "./workflows-run-daten";

// What the tests of the steps for entries share: next to the base with the wines another one with orders, which link to
// them and have a field of every type that says something.

export type Step = [string, string, Record<string, unknown>];
export const ADDED: Step = ["start", "entry.created", { tableId: wines.id }];

/** One step after the other behind the trigger for a new wine. */
export const line = (...more: Step[]): Workflow =>
  flow(
    [ADDED, ...more],
    ...more.map(([id], at) => `${more[at - 1]?.[0] ?? ADDED[0]} > ${id}`),
  );

export const set = (field: string, value: unknown) => ({ field, value });
export const when = (
  field: string,
  comparison: string,
  ...values: unknown[]
) => ({ field, comparison, values });

export async function setUpShop() {
  const place = got(
    await createBase(member, ws.own, { name: "Einkauf" }),
    "created",
  ).base.id;
  const table = await newTable(member, place, "Bestellungen");
  const add = async (input: Parameters<typeof addField>[2]) =>
    (await addField(member, table, input)).id;
  const currency = { kind: "currency", currency: "EUR" } as const;
  const amount = await add({
    ...{ name: "Betrag", type: "number", format: currency },
  });
  const field = {
    amount,
    day: await add({ name: "Tag", type: "date" }),
    done: await add({ name: "Erledigt", type: "checkbox" }),
    state: await add({
      ...{ name: "Status", type: "single_select" },
      options: [{ name: "Offen" }, { name: "Geliefert" }],
    }),
    tags: await add({
      ...{ name: "Marken", type: "multi_select" },
      options: [{ name: "Eilig" }, { name: "Groß" }],
    }),
    who: await add({ name: "Wer", type: "person" }),
    site: await add({ name: "Seite", type: "url" }),
    mail: await add({ name: "Mail", type: "email" }),
    note: await add({ name: "Notiz", type: "long_text" }),
    paper: await add({ name: "Beleg", type: "file" }),
    wines: await add({
      ...{ name: "Weine", type: "link" },
      link: {
        ...{ kind: "entry", tableId: wines.id, multiple: true },
        otherSide: { name: "Bestellungen", multiple: true },
      },
    }),
    task: await add({
      ...{ name: "Aufgabe", type: "link" },
      link: { kind: "task", multiple: false },
    }),
    double: await add({
      ...{ name: "Doppelt", type: "formula" },
      formula: { stored: `{#${amount}} * 2` },
    }),
    created: await add({ name: "Angelegt", type: "created_at" }),
    by: await add({ name: "Von", type: "created_by" }),
  };
  const names = await add({
    ...{ name: "Namen", type: "lookup" },
    lookup: {
      linkFieldId: field.wines,
      aggregation: "list",
      fieldId: wines.name,
    },
  });
  const stock = await add({
    ...{ name: "Vorrat", type: "lookup" },
    lookup: {
      linkFieldId: field.wines,
      aggregation: "sum",
      fieldId: wines.stock,
    },
  });
  const options = JSON.parse(
    sql(
      `SELECT json_object_agg(name, id) FROM app.base_field_option WHERE table_id = '${table.id}'`,
    ),
  ) as Record<"Offen" | "Geliefert" | "Eilig" | "Groß", string>;
  return {
    ...{ place, table, field: { ...field, names, stock }, options },
    /** The field of the wines with their orders. */
    orders: sql(
      `SELECT target_field_id FROM app.base_link WHERE field_id = '${field.wines}'`,
    ),
  };
}
export type Shop = Awaited<ReturnType<typeof setUpShop>>;

/** Makes the account what the role says in the base or project, or nothing of it. */
export const grant = (
  place: string,
  who: keyof typeof ids,
  key: string | null,
  kind: "base" | "project" = "base",
) =>
  admin(
    `DELETE FROM app.place_member WHERE place_id = '${place}' AND user_id = '${ids[who]}';
${
  key === null
    ? ""
    : `INSERT INTO app.place_member (place_id, workspace_id, kind, user_id, role_id)
  VALUES ('${place}', '${ws.own}', '${kind}', '${ids[who]}', ${role(key)});`
}`,
  );

/** Publishes it for the base with the wines, adds one and carries out what follows. */
export async function addedWith(
  document: Workflow,
  values: Record<string, unknown> = { [wines.name]: "Riesling" },
  who: Actor = member,
): Promise<{ of: WorkflowState; wine: string }> {
  const of = await publish(document, base, who);
  const wine = await addWine(values);
  await work();
  return { of, wine };
}
/** What a step has brought. */
export const broughtBy = (of: WorkflowState, step: string) =>
  JSON.parse(
    sql(
      `SELECT s.data FROM app.automation_run_step s JOIN app.automation_run w ON w.id = s.run_id
        WHERE w.automation_id = '${of.id}' AND s.step_id = '${step}' ORDER BY w.seq DESC LIMIT 1`,
    ),
  );
/** The entry that the step has created. */
export const madeBy = (of: WorkflowState, step: string): string =>
  broughtBy(of, step).entry.id;
export const read = async (
  table: Table,
  id: string,
): Promise<BaseEntry | null> => getBaseEntry(member, table.base, table.id, id);
export const expectSteps = (of: WorkflowState, ...expected: string[]) =>
  expect(steps(of).slice(1)).toEqual(expected);
/** How many entries and links the table has, and how often they were written. */
export const standing = ({ id }: Pick<Table, "id">): string =>
  sql(
    `SELECT concat_ws(' ', count(*), sum(e.version), (SELECT count(*) FROM app.base_entry_link l JOIN app.base_entry x ON x.id = l.entry_id WHERE x.table_id = '${id}'))
       FROM app.base_entry e WHERE e.table_id = '${id}'`,
  );
