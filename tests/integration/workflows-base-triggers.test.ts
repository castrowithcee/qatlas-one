import { randomInt, randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  createBaseApp,
  createBasePageForm,
  giveAppAccess,
  issueFormChallenge,
  makeAppPublic,
  previewPublicApp,
  publishBaseApp,
  sendAppForm,
  sendBasePageForm,
  sendPublicForm,
  type AppFormPlace,
} from "@/lib/apps";
import type { AppDocument } from "@/lib/apps/format";
import { changeBaseAutomation, listBaseAutomations } from "@/lib/automations";
import { changeBaseEntry, createBase, getBaseEntry } from "@/lib/bases";
import { writeEntries } from "@/lib/bases/entries";
import type { AltchaChallenge } from "@/lib/bot-protection/challenge";
import { solveBotChallenge } from "@/lib/bot-protection/solve";
import { withActingAccount } from "@/lib/db";
import { createBlockId } from "@/lib/pages/format/ids";
import { createStorageKey } from "@/lib/storage";
import { muteWebhooks } from "@/lib/webhooks";
import {
  createWorkflow,
  publishWorkflow,
  type WorkflowPlace,
  type WorkflowState,
} from "@/lib/workflows/operations";
import { got, type Table } from "./bases-papierkorb-daten";
import {
  addEntry,
  addField,
  newTable,
  secured,
} from "./bases-persoenlich-daten";
import {
  actor,
  admin,
  ids,
  role,
  setUp,
  sql,
  tearDown,
  team,
  ws,
} from "./persoenlicher-bereich-daten";
import { waitFor } from "./stack";
import { clear, flow, publish } from "./workflows-run-daten";

// What sets a workflow of a base off: any change of an entry, a form, and a condition that comes true, with links and
// kept results of formulas among the fields. The owner manages the base, the colleague fills in the app.
vi.mock("@/lib/db", async () => import("./psql-db"));

const owner = actor("owner");
let place: WorkflowPlace;
let wines: Table;
let makers: Table;
const field = {} as Record<
  "stock" | "double" | "maker" | "wines" | "photo",
  string
>;
const maker = {} as Record<"north" | "south", string>;
const photo = randomUUID();

const start = (
  type: string,
  settings: Record<string, unknown> = {},
  table = wines,
) =>
  flow(
    [
      ["start", type, { tableId: table.id, ...settings }],
      ["tell", "notification.send", { to: ids.owner, about: "start.entry" }],
    ],
    "start > tell",
  );
const on = (...of: Parameters<typeof start>) =>
  publish(start(...of), place, owner);
const onField = (fieldId: string, rest: Record<string, unknown> = {}) =>
  on("entry.field_changed", { fieldId, ...rest });
/** The entries that set it off, in their order. */
const entriesOf = ({ id }: WorkflowState): string[] => {
  const all = sql(
    `SELECT string_agg(object_id::text, ',' ORDER BY seq) FROM app.automation_run WHERE automation_id = '${id}'`,
  );
  return all === "" ? [] : all.split(",");
};
const timesOf = (of: WorkflowState) => entriesOf(of).length;
const change = async (
  id: string,
  values: Record<string, unknown>,
  { base, id: table } = wines,
) => {
  const { version } = (await getBaseEntry(owner, base, table, id))!;
  got(
    await changeBaseEntry(owner, base, table, id, { version, values }),
    "changed",
  );
};
const addWine = (values: Record<string, unknown> = {}) =>
  addEntry(owner, wines, values);

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
  setUp();
  secured(ids.owner);
  const base = got(
    await createBase(owner, ws.own, { name: "Keller" }),
    "created",
  ).base.id;
  place = { kind: "base", id: base };
  wines = await newTable(owner, base, "Weine");
  makers = await newTable(owner, base, "Winzer");
  const add = async (input: Parameters<typeof addField>[2]) =>
    (await addField(owner, wines, input)).id;
  field.stock = await add({ name: "Bestand", type: "number" });
  field.double = await add({
    ...{ name: "Doppelt", type: "formula" },
    formula: { stored: `{#${field.stock}} * 2` },
  });
  field.maker = await add({
    ...{ name: "Winzer", type: "link" },
    link: {
      ...{ kind: "entry", tableId: makers.id, multiple: true },
      otherSide: { name: "Weine", multiple: true },
    },
  });
  field.wines = sql(
    `SELECT target_field_id FROM app.base_link WHERE field_id = '${field.maker}'`,
  );
  field.photo = await add({ name: "Foto", type: "file" });
  maker.north = await addEntry(owner, makers, { [makers.name]: "Nord" });
  maker.south = await addEntry(owner, makers, { [makers.name]: "Süd" });
  admin(`BEGIN;
INSERT INTO app.file (id, workspace_id, base_id, name) VALUES ('${photo}', '${ws.own}', '${base}', 'Foto.txt');
INSERT INTO app.file_version (file_id, workspace_id, number, name, content_type, size, sha256, storage_key)
  VALUES ('${photo}', '${ws.own}', 1, 'Foto.txt', 'application/octet-stream', 0, repeat('0', 64), '${createStorageKey()}');
COMMIT;`);
}, 120_000);
afterEach(clear);
afterAll(tearDown);

describe("a change of an entry", () => {
  it("counts once, whatever is saved together, and creating it is none", async () => {
    const any = await on("entry.changed");
    const other = await on("entry.changed", {}, makers);
    const id = await addWine({
      ...{ [field.stock]: 13, [field.maker]: [maker.north] },
      [field.photo]: [photo],
    });
    expect(entriesOf(any)).toEqual([]);
    // What is at the other end has one link more.
    expect(entriesOf(other)).toEqual([maker.north]);

    await change(id, {
      ...{ [wines.name]: "Riesling", [field.stock]: 11 },
      ...{ [field.maker]: [maker.south], [field.photo]: [] },
    });
    expect(entriesOf(any)).toEqual([id]);
    expect(entriesOf(other).slice(1).sort()).toEqual(
      [maker.north, maker.south].sort(),
    );
    await change(id, { [field.photo]: [photo] });
    await change(id, { [field.maker]: [] });
    expect(timesOf(any)).toBe(3);
    await change(id, { [field.stock]: 11 });
    expect(timesOf(any)).toBe(3);
    const done = await waitFor(
      async () =>
        sql(
          `SELECT string_agg(DISTINCT status, ',') FROM app.automation_run WHERE automation_id = '${any.id}'`,
        ),
      (status) => status === "done",
      60_000,
      200,
    );
    expect(done).toBe("done");
  });

  it("is none when only the result of a formula comes later", async () => {
    const id = await addWine({ [field.stock]: 3 });
    const any = await on("entry.changed");
    const result = await onField(field.double);
    // As the worker writes it when a change had no time for it.
    admin(
      `UPDATE app.base_entry_with_trash SET doc = doc || '{"${field.double}": 7}' WHERE id = '${id}';`,
    );
    expect(timesOf(any)).toBe(0);
    expect(timesOf(result)).toBe(1);
  });

  it("is told by many entries at once, and by none of an import", async () => {
    const all = await Promise.all([addWine(), addWine(), addWine()]);
    const any = await on("entry.changed");
    const write = (stock: number, muted: boolean) =>
      withActingAccount(owner, async (client) => {
        if (muted) await muteWebhooks(client);
        const versions = JSON.parse(
          sql(
            `SELECT json_object_agg(id, version) FROM app.base_entry WHERE id IN (${all.map((id) => `'${id}'`).join(",")})`,
          ),
        ) as Record<string, number>;
        got(
          await writeEntries(
            ...([client, place.id, wines.id] as const),
            all.map((id) => ({
              ...{ id, version: versions[id]! },
              values: { [field.stock]: stock },
            })),
          ),
          "written",
        );
      });
    await write(1, true);
    expect(timesOf(any)).toBe(0);
    await write(2, false);
    expect(entriesOf(any).sort()).toEqual([...all].sort());
  });
});

describe("a condition that comes true", () => {
  it("holds for links: a certain target that is new, or the last one that goes", async () => {
    const any = await onField(field.maker);
    const south = await onField(field.maker, { value: maker.south });
    const none = await onField(field.maker, { value: null });
    const noPhoto = await onField(field.photo, { value: null });
    const all = () => [any, south, none, noPhoto].map(timesOf);
    const { north } = maker;
    const id = await addWine({ [field.maker]: [north, maker.south] });
    expect(all()).toEqual([0, 0, 0, 0]);
    await change(id, { [field.maker]: [north] });
    expect(all()).toEqual([1, 0, 0, 0]);
    await change(id, { [field.maker]: [north, maker.south] });
    expect(all()).toEqual([2, 1, 0, 0]);
    // Replaced, which is no moment without one.
    await change(id, { [field.maker]: [north] });
    await change(id, { [field.maker]: [maker.south] });
    expect(all()).toEqual([4, 2, 0, 0]);
    await change(id, { [field.maker]: [], [field.photo]: [photo] });
    expect(all()).toEqual([5, 2, 1, 0]);
    await change(id, { [field.photo]: [] });
    expect(all()).toEqual([5, 2, 1, 1]);
  });

  it("holds at the other end of a link and for a kept result", async () => {
    const id = await addWine({ [field.stock]: 20 });
    const linked = await on(
      ...([
        "entry.field_changed",
        { fieldId: field.wines, value: id },
        makers,
      ] as const),
    );
    const low = await onField(field.double, { comparison: "lt", value: 24 });
    await change(id, { [field.maker]: [maker.north] });
    await change(id, { [field.stock]: 12 });
    expect(timesOf(low)).toBe(0);
    for (const stock of [11, 10, 12, 1]) {
      await change(id, { [field.stock]: stock });
    }
    expect(entriesOf(linked)).toEqual([maker.north]);
    expect(timesOf(low)).toBe(2);
  });

  it("names only what the field leads to and the account sees", async () => {
    const wine = await addWine();
    for (const settings of [
      { fieldId: field.maker, value: randomUUID() },
      { fieldId: field.maker, value: wine },
      { fieldId: field.photo, value: photo },
    ]) {
      const { workflow } = got(
        await createWorkflow(owner, place, {
          document: start("entry.field_changed", settings),
        }),
        "created",
      );
      expect(
        await publishWorkflow(owner, place, workflow.id, workflow.version),
        JSON.stringify(settings),
      ).toMatchObject({ status: "unusable", stepId: "start" });
    }
  });
});

describe("a form", () => {
  const page = createBlockId();
  const block = createBlockId();
  const document = (): AppDocument =>
    ({
      version: 1,
      pages: [
        {
          ...{ id: page, name: "Melden", kind: "free" },
          blocks: [
            {
              ...{ id: block, x: 0, y: 0, w: 12, h: 1 },
              ...{ type: "form", tableId: wines.id },
              fields: [{ fieldId: wines.name }, { fieldId: field.maker }],
            },
          ],
        },
      ],
    }) as unknown as AppDocument;

  async function sendWithoutAccount(
    at: AppFormPlace,
    values: Record<string, unknown>,
  ) {
    let challenge: AltchaChallenge;
    // The form was opened some time ago, or it would be taken for one that a machine fills in.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 3_000 });
    try {
      challenge = got(await issueFormChallenge(at), "ok")
        .challenge as AltchaChallenge;
    } finally {
      vi.useRealTimers();
    }
    const proof = (await solveBotChallenge(challenge))!;
    const input = { values, proof, trap: "" };
    return sendPublicForm(at, input, {
      headers: new Headers({
        "x-forwarded-for": `10.${randomInt(100, 200)}.${randomInt(256)}.${randomInt(1, 255)}`,
      }),
      ...{ key: randomUUID(), body: JSON.stringify(input) },
    });
  }

  it("sets off what waits for one, wherever it is, and nothing else does", async () => {
    const { id: base } = place;
    const form = await on("entry.form_submitted");
    const created = await on("entry.created");
    const any = await on("entry.changed");
    const counts = () => [form, created, any].map(timesOf);
    const { app } = got(
      await createBaseApp(owner, base, {
        name: "Melden",
        document: document(),
      }),
      "created",
    );
    got(await publishBaseApp(owner, base, app.id, { version: 1 }), "published");
    got(
      await giveAppAccess(owner, base, app.id, {
        ...{ holder: { accountId: ids.colleague }, level: "edit" },
      }),
      "granted",
    );
    const at = { appId: app.id, pageId: page, blockId: block };
    const values = { [wines.name]: "Gemeldet", [field.maker]: [maker.north] };
    expect(await sendAppForm(actor("colleague"), at, values)).toEqual({
      status: "sent",
    });
    expect(counts()).toEqual([1, 1, 0]);

    const { preview } = got(await previewPublicApp(owner, base, app.id), "ok");
    got(
      await makeAppPublic(owner, base, app.id, { token: preview.token }),
      "public",
    );
    expect(
      await sendWithoutAccount(at, { [wines.name]: "Ohne Konto" }),
    ).toEqual({ status: "sent" });
    expect(counts()).toEqual([2, 2, 0]);

    admin(`INSERT INTO app.place_member (place_id, workspace_id, kind, user_id, role_id)
  VALUES ('${team.teamspace}', '${ws.own}', 'teamspace', '${ids.owner}', ${role("project_manager")});`);
    const { form: onPage } = got(
      await createBasePageForm(owner, team.page, {
        ...{ baseId: base, tableId: wines.id },
        settings: { fields: [{ fieldId: wines.name }] },
      }),
      "created",
    );
    expect(
      await sendBasePageForm(owner, team.page, onPage.id, {
        [wines.name]: "Auf der Seite",
      }),
    ).toEqual({ status: "sent" });
    expect(counts()).toEqual([3, 3, 0]);

    const id = await addWine({ [wines.name]: "Von Hand" });
    await change(id, { [wines.name]: "Geändert" });
    expect(counts()).toEqual([3, 4, 1]);
    expect(entriesOf(form)).not.toContain(id);
  });
});

describe("the former endpoints", () => {
  it("only show and switch a workflow with such a trigger", async () => {
    for (const type of ["entry.changed", "entry.form_submitted"]) {
      const made = await on(type);
      const { items } = got(await listBaseAutomations(owner, place.id), "ok");
      expect(items).toMatchObject([
        {
          ...{ id: made.id, readOnly: true, isPublished: true, active: true },
          ...{ trigger: null, action: null },
        },
      ]);
      const change = (what: object) =>
        changeBaseAutomation(owner, place.id, made.id, {
          ...{ version: made.version, ...what },
        });
      const trigger = { type: "entry.created", tableId: wines.id };
      expect(await change({ trigger })).toEqual({ status: "read_only" });
      const { automation } = got(await change({ active: false }), "changed");
      expect(automation).toMatchObject({ isPublished: true, active: false });
      clear();
    }
  });
});
