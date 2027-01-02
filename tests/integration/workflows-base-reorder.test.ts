import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createBaseApp, publishBaseApp } from "@/lib/apps";
import { pressButton } from "@/lib/automations/buttons";
import { changeBaseEntry } from "@/lib/bases";
import { createWorkflow } from "@/lib/workflows/operations";
import { testWorkflow } from "@/lib/workflows/test-run";
import type { Workflow } from "@/lib/workflows/schema";
import { got, type Table } from "./bases-papierkorb-daten";
import {
  addEntry,
  addField,
  newTable,
  secured,
} from "./bases-persoenlich-daten";
import { ids, sql, team } from "./persoenlicher-bereich-daten";
import {
  read,
  set,
  setUpShop,
  when,
  type Shop,
} from "./workflows-entries-daten";
import {
  appWithForm,
  openToAll,
  sendWithoutAccount,
} from "./workflows-form-daten";
import {
  base,
  colleague,
  create,
  expectRuns,
  flow,
  member,
  ordered,
  publish,
  reset,
  runs,
  setUpRuns,
  steps,
  tearDownRuns,
  work,
} from "./workflows-run-daten";

// A whole workflow over two bases: when a wine runs low and no order is open, somebody is asked to order more. Set off
// by a change, by a button and by a form that is filled in without an account.
vi.mock("@/lib/db", async () => import("./psql-db"));

let shop: Shop;
let wines: Table;
const field = {} as Record<
  "stock" | "grape" | "state" | "note" | "orders" | "button",
  string
>;
const option = {} as Record<string, string>;
const bottle = {} as Record<"riesling" | "barbera" | "pinot" | "blend", string>;

/** What the trigger is, and after it always the same. */
const reorder = (type: string, settings: object = {}): Workflow => {
  const wine = (id: string) => `start.entry.values.${id}`;
  const is = (data: string, comparison: string, ...values: unknown[]) => ({
    ...{ data, comparison, values },
  });
  return flow(
    [
      ["start", type, { tableId: wines.id, ...settings }],
      [
        "low",
        "flow.if",
        {
          match: "all",
          conditions: [
            is(wine(field.stock), "lt", 12),
            is(wine(field.grape), "ne", option["Cuvée"]),
          ],
        },
      ],
      [
        "find",
        "entry.search",
        {
          tableId: shop.table.id,
          filter: [
            when(shop.field.state, "eq", shop.options.Offen),
            when(field.orders, "eq", { data: "start.entry" }),
          ],
        },
      ],
      [
        "none",
        "flow.if",
        { match: "all", conditions: [is("find.count", "eq", 0)] },
      ],
      create("order", "{{start.entry.name}} nachbestellen"),
      [
        "give",
        "task.set_field",
        { task: "order.task", field: "assignee", value: ids.colleague },
      ],
      ["tell", "notification.send", { to: ids.colleague, about: "order.task" }],
      [
        "note",
        "entry.change",
        {
          entries: "start.entry",
          values: [
            set(field.note, {
              text: `{{start.entry.name}}: nur noch {{${wine(field.stock)}}} Flaschen. Jonas bestellt nach.`,
            }),
          ],
        },
      ],
      [
        "enough",
        "entry.change",
        {
          entries: "start.entry",
          values: [set(field.state, option.Ausreichend)],
        },
      ],
    ],
    "start > low",
    "low.met > find",
    "find > none",
    "none.met > order",
    "order > give",
    "give > tell",
    "tell > note",
    "low.otherwise > enough",
  );
};
const ORDERS = [
  ...["low met done", "find next done nothing_found", "none met done"],
  ...["order next done", "give next done", "tell next done", "note next done"],
];
const WAITS = ["low met done", "find next done", "none otherwise done"];
const SUFFICES = ["low otherwise done", "enough next done"];
const noteOf = async (id: string) =>
  (await read(wines, id))!.values[field.note] ?? null;

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
  await setUpRuns();
  secured(ids.member);
  shop = await setUpShop();
  wines = await newTable(member, team.base, "Keller");
  const add = async (input: Parameters<typeof addField>[2]) =>
    (await addField(member, wines, input)).id;
  const choice = (name: string, ...options: string[]) =>
    add({
      ...{ name, type: "single_select" },
      options: options.map((name) => ({ name })),
    });
  field.stock = await add({ name: "Bestand", type: "number" });
  field.grape = await choice(
    "Rebsorte",
    ...["Riesling", "Barbera", "Grauburgunder", "Cuvée"],
  );
  field.state = await choice("Status", "Knapp", "Ausreichend");
  field.note = await add({ name: "Notiz", type: "long_text" });
  field.button = await add({
    ...{ name: "Prüfen", type: "button", label: "Prüfen" },
  });
  field.orders = (
    await addField(member, shop.table, {
      ...{ name: "Flaschen", type: "link" },
      link: { kind: "entry", tableId: wines.id, multiple: true },
    })
  ).id;
  Object.assign(
    option,
    JSON.parse(
      sql(
        `SELECT json_object_agg(name, id) FROM app.base_field_option WHERE table_id = '${wines.id}'`,
      ),
    ),
  );
  const wine = (name: string, grape: string, stock: number) =>
    addEntry(member, wines, {
      ...{ [wines.name]: name, [field.grape]: option[grape] },
      [field.stock]: stock,
    });
  bottle.riesling = await wine("Riesling Kabinett", "Riesling", 8);
  bottle.barbera = await wine("Barbera d’Alba", "Barbera", 64);
  bottle.pinot = await wine("Pinot Gris", "Grauburgunder", 5);
  bottle.blend = await wine("Cuvée", "Cuvée", 2);
  const order = (name: string, state: string, of: string) =>
    addEntry(member, shop.table, {
      ...{ [shop.table.name]: name, [shop.field.state]: state },
      [field.orders]: [of],
    });
  await order("Unterwegs", shop.options.Offen, bottle.pinot);
  await order("Längst da", shop.options.Geliefert, bottle.riesling);
}, 120_000);
afterEach(reset);
afterAll(tearDownRuns);

it("comes to the same in a test as with real entries", async () => {
  const cases = [
    [bottle.riesling, ORDERS],
    [bottle.barbera, SUFFICES],
    [bottle.pinot, WAITS],
    [bottle.blend, SUFFICES],
  ] as const;
  const document = reorder("entry.field_changed", { fieldId: field.stock });
  const made = got(await createWorkflow(member, base, { document }), "created");
  for (const [id, expected] of cases) {
    const tested = got(
      await testWorkflow(member, base, made.workflow.id, { type: "entry", id }),
      "tested",
    );
    expect(
      tested.steps
        .slice(1)
        .map(({ stepId, outlet, status, reason }) =>
          [stepId, outlet, status, reason].filter(Boolean).join(" "),
        ),
    ).toEqual(expected);
  }
  expect(ordered()).toEqual([]);

  const of = await publish(document, base);
  for (const [at, [id, expected]] of cases.entries()) {
    const { version, values } = (await read(wines, id))!;
    got(
      await changeBaseEntry(member, wines.base, wines.id, id, {
        version,
        values: { [field.stock]: (values[field.stock] as number) - 1 },
      }),
      "changed",
    );
    const before = steps(of).length;
    await work();
    expect(steps(of).slice(before + 1)).toEqual(expected);
    expect(runs(of)).toHaveLength(at + 1);
  }
  expect(new Set(runs(of))).toEqual(new Set(["done"]));
  expect(ordered()).toEqual(["Riesling Kabinett nachbestellen"]);
  expect(
    sql(
      `SELECT t.assignee_id FROM app.task t WHERE t.title = 'Riesling Kabinett nachbestellen'`,
    ),
  ).toBe(ids.colleague);
  expect(await noteOf(bottle.riesling)).toBe(
    "Riesling Kabinett: nur noch 7 Flaschen. Jonas bestellt nach.",
  );
  expect(await noteOf(bottle.pinot)).toBeNull();
  for (const [id, state] of [
    [bottle.barbera, option.Ausreichend],
    [bottle.pinot, undefined],
  ] as const) {
    expect((await read(wines, id))!.values[field.state]).toBe(state);
  }
});

it("runs for whoever presses the button, in the name of who published it", async () => {
  const of = await publish(
    reorder("entry.button_pressed", { fieldId: field.button }),
    base,
  );
  got(
    await pressButton(colleague, {
      ...{ baseId: wines.base, tableId: wines.id },
      ...{ entryId: bottle.riesling, fieldId: field.button },
    }),
    "pressed",
  );
  await work();
  expectRuns(of, "done");
  expect(ordered()).toEqual(["Riesling Kabinett nachbestellen"]);
});

it("runs for a form that is filled in without an account", async () => {
  const of = await publish(reorder("entry.form_submitted"), base);
  const { document, formIn } = appWithForm(wines.id, [
    ...[wines.name, field.stock],
  ]);
  const { app } = got(
    await createBaseApp(member, wines.base, { name: "Melden", document }),
    "created",
  );
  got(
    await publishBaseApp(member, wines.base, app.id, { version: 1 }),
    "published",
  );
  await openToAll(member, wines.base, app.id);
  const name = `Fund ${randomUUID().slice(0, 8)}`;
  expect(
    await sendWithoutAccount(formIn(app.id), {
      ...{ [wines.name]: name, [field.stock]: 3 },
    }),
  ).toEqual({ status: "sent" });
  await work();
  expectRuns(of, "done");
  expect(ordered()).toEqual([`${name} nachbestellen`]);
});
