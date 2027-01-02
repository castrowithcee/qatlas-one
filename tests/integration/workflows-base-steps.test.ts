import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { writeBaseEntries } from "@/lib/bases";
import { createWorkflow } from "@/lib/workflows/operations";
import { testWorkflow } from "@/lib/workflows/test-run";
import { got } from "./bases-papierkorb-daten";
import { addEntry } from "./bases-persoenlich-daten";
import { ids, sql, team } from "./persoenlicher-bereich-daten";
import {
  addedWith,
  broughtBy,
  expectSteps,
  line,
  madeBy,
  read,
  set,
  setUpShop,
  standing,
  when,
  type Shop,
  type Step,
} from "./workflows-entries-daten";
import {
  addWine,
  base,
  create,
  expectRuns,
  flow,
  limit,
  member,
  ordered,
  reset,
  setUpRuns,
  steps,
  tearDownRuns,
  wines,
  work,
} from "./workflows-run-daten";

// What workflows do with the entries of any table: search, create, change, link and delete them, here from a base with
// wines in another one with their orders.
vi.mock("@/lib/db", async () => import("./psql-db"));

let shop: Shop;
const order = {} as Record<"one" | "two" | "three", string>;
const wine = {} as Record<"riesling" | "merlot", string>;

const search = (settings: Record<string, unknown> = {}, id = "find"): Step => [
  id,
  "entry.search",
  { tableId: shop.table.id, ...settings },
];
const makes = (...values: object[]): Step => [
  "new",
  "entry.create",
  { tableId: shop.table.id, values },
];

beforeAll(async () => {
  await setUpRuns();
  shop = await setUpShop();
  const { table, field, options } = shop;
  wine.riesling = await addWine({
    ...{ [wines.name]: "Riesling", [wines.stock]: 8 },
  });
  wine.merlot = await addWine({
    ...{ [wines.name]: "Merlot", [wines.stock]: 3 },
  });
  const add = (values: Record<string, unknown>) =>
    addEntry(member, table, values);
  order.one = await add({
    ...{ [table.name]: "Eins", [field.amount]: 5.5, [field.done]: true },
    ...{ [field.day]: "2031-01-10", [field.state]: options.Offen },
    ...{ [field.tags]: [options.Eilig], [field.who]: ids.member },
    ...{
      [field.site]: "https://wein.test/",
      [field.mail]: "order@example.com",
    },
    ...{ [field.note]: "Langer Text", [field.wines]: [wine.riesling] },
  });
  order.two = await add({
    ...{ [table.name]: "Zwei", [field.amount]: 20 },
    ...{ [field.day]: "2031-02-10", [field.state]: options.Geliefert },
    [field.tags]: [options.Eilig, options["Groß"]],
    [field.wines]: [wine.riesling, wine.merlot],
  });
  order.three = await add({ [table.name]: "Drei" });
}, 120_000);
afterEach(reset);
afterAll(async () => {
  limit(null);
  await tearDownRuns();
});

describe("a search", () => {
  const found = (data: { entries: { id: string }[] }) =>
    data.entries
      .map(
        ({ id }) =>
          Object.entries(order).find(([, known]) => known === id)?.[0],
      )
      .join(" ");

  it("compares fields of every type with fixed values and with data", async () => {
    const { table, field, options } = shop;
    const stock = { data: `start.entry.values.${wines.stock}` };
    const empty = { data: `start.entry.values.${wines.due}` };
    const day = { data: "start.day" };
    const searches: [string, Record<string, unknown>][] = [
      ["one two three", {}],
      ["one two three", { filter: [] }],
      [
        "one two",
        {
          filter: [when(table.name, "contains", "EIN", "zw")],
          sort: [{ field: field.amount }],
        },
      ],
      [
        "two",
        { filter: [when(table.name, "eq", { text: "{{start.entry.name}}" })] },
      ],
      ["one", { filter: [when(field.amount, "lt", 20)] }],
      ["two", { filter: [when(field.amount, "eq", stock)] }],
      ["two", { filter: [when(field.day, "gte", "2031-02-01")] }],
      ["one two", { filter: [when(field.day, "ne", day, null)] }],
      ["one", { filter: [when(field.done, "eq", true)] }],
      ["one", { filter: [when(field.state, "eq", options.Offen)] }],
      ["one three", { filter: [when(field.tags, "ne", options["Groß"])] }],
      ["one", { filter: [when(field.who, "eq", ids.member)] }],
      ["one", { filter: [when(field.site, "contains", "wein.test")] }],
      ["two three", { filter: [when(field.mail, "eq", null)] }],
      ["one", { filter: [when(field.note, "contains", "lang")] }],
      ["one two three", { filter: [when(field.paper, "eq", null)] }],
      ["two", { filter: [when(field.wines, "eq", wine.merlot)] }],
      ["", { filter: [when(field.wines, "eq", { data: "start.entry" })] }],
      ["two", { filter: [when(field.double, "gt", 30)] }],
      ["two", { filter: [when(field.names, "eq", "Merlot")] }],
      ["two", { filter: [when(field.stock, "gt", 10)] }],
      ["one two three", { filter: [when(field.created, "gte", "2020-01-01")] }],
      ["one two three", { filter: [when(field.by, "eq", ids.member)] }],
      // All of them, or one.
      [
        "",
        {
          filter: [when(field.amount, "gt", 10), when(field.done, "eq", true)],
        },
      ],
      [
        "one two",
        {
          match: "any",
          filter: [when(field.amount, "gt", 10), when(field.done, "eq", true)],
        },
      ],
      // Data that is empty is nothing that a field could be like.
      ["", { filter: [when(field.day, "eq", empty)] }],
      ["one two three", { filter: [when(field.day, "ne", empty)] }],
      [
        "one",
        {
          match: "any",
          filter: [when(field.day, "eq", empty), when(field.done, "eq", true)],
        },
      ],
      ["", { match: "any", filter: [when(field.day, "eq", empty)] }],
      ["two one three", { sort: [{ field: field.amount, descending: true }] }],
    ];
    const { of } = await addedWith(
      line(...searches.map(([, its], at) => search(its, `s${at}`))),
      { [wines.name]: "Zwei", [wines.stock]: 20 },
    );
    expectRuns(of, "done");
    expect(
      searches.map(([, its], at) => [found(broughtBy(of, `s${at}`)), its]),
    ).toEqual(searches);
    expect(broughtBy(of, "s0")).toMatchObject({ count: 3, more: false });
    expect(steps(of)).toContain("s17 next done nothing_found");
  });

  it("reads as many as a repetition may have passes, and tells that there were more", async () => {
    const document = flow(
      [
        ["start", "entry.created", { tableId: wines.id }],
        search({ sort: [{ field: shop.table.name }] }),
        ["loop", "flow.each", { list: "find.entries" }],
        create("in", "{{loop.item.name}}"),
        [
          "if",
          "flow.if",
          {
            match: "all",
            conditions: [
              { data: "find.more", comparison: "eq", values: [true] },
              { data: "find.count", comparison: "eq", values: [2] },
            ],
          },
        ],
        create("after", "{{find.count}} und mehr"),
      ],
      "start > find",
      "find > loop",
      "loop.each > in",
      "loop.done > if",
      "if.met > after",
    );
    limit({ steps: 100, passes: 2, runs: 100 });
    try {
      const { of } = await addedWith(document);
      expectRuns(of, "done");
      expect(broughtBy(of, "find")).toMatchObject({ count: 2, more: true });
      expect(ordered()).toEqual(["Drei", "Eins", "2 und mehr"]);
    } finally {
      limit(null);
    }
  });
});

describe("creating", () => {
  it("fills in fixed values, texts, data and links, and hands the entry on", async () => {
    const { table, field, options } = shop;
    const { of, wine: added } = await addedWith(
      line(
        ["task", "task.create", { projectId: team.project, title: "x" }],
        makes(
          set(table.name, {
            text: `{{start.entry.name}}: {{start.entry.values.${wines.stock}}} {{start.entry.values.${wines.state}}}`,
          }),
          set(field.amount, { data: `start.entry.values.${wines.stock}` }),
          set(field.day, "2027-03-01"),
          set(field.state, options.Offen),
          set(field.tags, [options.Eilig]),
          set(field.who, { data: `start.entry.values.${wines.person}` }),
          set(field.wines, { data: "start.entry" }),
          set(field.task, { data: "task.task" }),
          set(field.note, { text: "{{start.day}}" }),
        ),
        create(
          "tell",
          `{{new.entry.name}}, {{new.entry.values.${field.amount}}}, {{new.entry.values.${field.double}}}, {{new.entry.values.${field.names}}}, {{new.entry.values.${field.wines}}}, {{new.entry.values.${field.tags}}}, {{new.entry.values.${field.by}}}, {{new.entry.values.${field.paper}}}.`,
        ),
      ),
      {
        ...{ [wines.name]: "Riesling", [wines.stock]: 8 },
        ...{ [wines.state]: wines.low, [wines.person]: ids.member },
      },
    );
    expectRuns(of, "done");
    const made = (await read(table, madeBy(of, "new")))!;
    const { id: task } = broughtBy(of, "task").task;
    expect(made.name).toBe("Riesling: 8 Knapp");
    expect(made.values).toMatchObject({
      ...{ [field.amount]: 8, [field.double]: 16, [field.day]: "2027-03-01" },
      ...{ [field.state]: options.Offen, [field.tags]: [options.Eilig] },
      ...{ [field.who]: ids.member, [field.wines]: [added] },
      ...{ [field.task]: [task], [field.by]: ids.member },
    });
    expect(made.values[field.note]).toMatch(/^\d{2}\.\d{2}\.\d{4}$/);
    expect(ordered()).toEqual([
      "Riesling: 8 Knapp, 8,00 €, 16,00 €, Riesling, Riesling, Eilig, Konto member, .",
    ]);
  });
});

describe("changing", () => {
  it("is done for one entry and for all that a search has found, or for none", async () => {
    const { table, field, options } = shop;
    const all = search({ filter: [when(table.name, "ne", "Zwei")] });
    const mark = (id: string, ...values: object[]): Step => [
      ...([id, "entry.change"] as const),
      { entries: "find.entries", values },
    ];
    const { of, wine: added } = await addedWith(
      line(
        all,
        mark("all", set(field.amount, 7), set(field.state, null)),
        mark("again", set(field.amount, 7)),
        [
          "one",
          "entry.change",
          {
            entries: "start.entry",
            values: [
              set(wines.name, { text: "{{start.entry.name}} neu" }),
              set(shop.orders, { data: "find.entries" }),
            ],
          },
        ],
        search({ filter: [when(table.name, "eq", "nie")] }, "none"),
        [
          "nothing",
          "entry.change",
          { entries: "none.entries", values: [set(field.amount, 1)] },
        ],
      ),
    );
    expectRuns(of, "done");
    expectSteps(
      of,
      ...["find next done", "all next done", "again next done unchanged"],
      ...["one next done", "none next done nothing_found"],
      "nothing next done nothing_found",
    );
    for (const id of [order.one, order.three]) {
      const { values } = (await read(table, id))!;
      expect(values).toMatchObject({ [field.amount]: 7, [field.double]: 14 });
      expect(values).not.toHaveProperty(field.state);
    }
    const { values } = (await read(table, order.two))!;
    expect(values).toMatchObject({
      ...{ [field.amount]: 20, [field.state]: options.Geliefert },
    });
    const changed = (await read({ ...wines, base: team.base }, added))!;
    expect(changed.name).toBe("Riesling neu");
    expect(changed.values[shop.orders]).toEqual(
      expect.arrayContaining([order.one, order.three]),
    );
  });

  it("takes all of it back when one of them is refused", async () => {
    const { table, field } = shop;
    const { of } = await addedWith(
      line(
        ["task", "task.create", { projectId: team.project, title: "x" }],
        makes(
          set(table.name, "Vergeben"),
          set(field.task, { data: "task.task" }),
        ),
        ["other", "task.create", { projectId: team.project, title: "y" }],
        search(),
        [
          "link",
          "entry.link",
          {
            ...{ entries: "find.entries", fieldId: field.task, mode: "add" },
            targets: { data: "other.task" },
          },
        ],
      ),
    );
    // The field takes one link, and the new entry has it already.
    expectRuns(of, "failed value_unavailable");
    for (const id of Object.values(order)) {
      expect((await read(table, id))!.values).not.toHaveProperty(field.task);
    }
    const { id: task } = broughtBy(of, "task").task;
    expect((await read(table, madeBy(of, "new")))!.values[field.task]).toEqual([
      task,
    ]);
  });
});

describe("linking", () => {
  it("adds and removes single links and leaves the others", async () => {
    const { table, field } = shop;
    const link = (id: string, mode: string, settings: object): Step => [
      ...([id, "entry.link"] as const),
      { entries: "find.entries", fieldId: field.wines, mode, ...settings },
    ];
    const before = (await read(table, order.two))!.values[field.wines];
    const { of, wine: added } = await addedWith(
      line(
        search({ filter: [when(field.wines, "eq", wine.merlot)] }),
        link("add", "add", { targets: { data: "start.entry" } }),
        link("again", "add", { targets: { data: "start.entry" } }),
        link("less", "remove", { targets: [wine.riesling] }),
        link("other", "add", {
          ...{ entries: "start.entry", fieldId: shop.orders },
          targets: [order.three],
        }),
      ),
    );
    expectRuns(of, "done");
    expectSteps(
      of,
      ...["find next done", "add next done", "again next done unchanged"],
      ...["less next done", "other next done"],
    );
    expect(before).toContain(wine.riesling);
    expect((await read(table, order.two))!.values[field.wines]).toEqual([
      ...[wine.merlot, added],
    ]);
    expect((await read(table, order.three))!.values[field.wines]).toContain(
      added,
    );
  });
});

describe("deleting", () => {
  it("puts one or all into the trash, and later steps miss them", async () => {
    const { table, field } = shop;
    got(
      await writeBaseEntries(
        ...([member, shop.place, table.id] as const),
        ["a", "b", "c"].map((name) => ({
          values: { [table.name]: `Weg ${name}`, [field.amount]: 1 },
        })),
      ),
      "written",
    );
    const { of, wine: added } = await addedWith(
      line(
        search({ filter: [when(table.name, "contains", "weg")] }),
        ["delete", "entry.delete", { entries: "find.entries" }],
        ["itself", "entry.delete", { entries: "start.entry" }],
        create("tell", "{{start.entry.name}}"),
      ),
    );
    expectRuns(of, "failed entry_unavailable");
    expectSteps(
      of,
      ...["find next done", "delete next done", "itself next done"],
      "tell failed entry_unavailable",
    );
    expect(
      sql(
        `SELECT count(*) FROM app.base_entry_with_trash
          WHERE deleted_at IS NOT NULL AND (id = '${added}' OR doc ->> '${table.name}' LIKE 'Weg %')`,
      ),
    ).toBe("4");
  });
});

describe("a test", () => {
  it("tells what each step would do and leaves nothing", async () => {
    const { table, field } = shop;
    const about = await addWine({ [wines.name]: "Probe", [wines.stock]: 1 });
    const document = line(
      search({ filter: [when(field.wines, "eq", wine.merlot)] }),
      makes(
        set(table.name, { text: "{{start.entry.name}}" }),
        set(field.wines, { data: "start.entry" }),
      ),
      [
        "change",
        "entry.change",
        { entries: "find.entries", values: [set(field.amount, 99)] },
      ],
      [
        "link",
        "entry.link",
        {
          ...{ entries: "new.entry", fieldId: field.wines, mode: "add" },
          targets: [wine.merlot],
        },
      ],
      ["delete", "entry.delete", { entries: "find.entries" }],
      ["itself", "entry.delete", { entries: "start.entry" }],
    );
    const made = got(
      await createWorkflow(member, base, { document }),
      "created",
    );
    await work();
    const all = () => [standing(table), standing(wines)];
    const before = all();
    const tested = got(
      await testWorkflow(member, base, made.workflow.id, {
        ...{ type: "entry", id: about },
      }),
      "tested",
    );
    expect(all()).toEqual(before);
    expect(tested).toMatchObject({ outcome: "done", reason: null });
    const at = (stepId: string) =>
      tested.steps.find((step: { stepId: string }) => step.stepId === stepId)!;
    expect(at("find").data).toMatchObject({
      ...{ count: 1, more: false },
      entries: { count: 1 },
    });
    // It was never there, so nothing leads to it.
    expect(at("new").data.entry).toMatchObject({
      ...{ type: "entry", state: "new", id: null, title: "Probe" },
    });
  });
});
