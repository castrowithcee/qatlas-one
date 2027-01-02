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
  changeWorkflow,
  createWorkflow,
  getWorkflow,
  publishWorkflow,
  type WorkflowState,
} from "@/lib/workflows/operations";
import { listWorkflowRuns, listWorkflowRunSteps } from "@/lib/workflows/runs";
import type { Workflow } from "@/lib/workflows/schema";
import { got } from "./bases-papierkorb-daten";
import { admin, ids, team } from "./persoenlicher-bereich-daten";
import {
  addedWith,
  grant,
  line,
  set,
  setUpShop,
  standing,
  when,
  type Shop,
  type Step,
} from "./workflows-entries-daten";
import {
  addWine,
  agent,
  base,
  colleague,
  expectRuns,
  flow,
  member,
  publish,
  reset,
  setUpRuns,
  tearDownRuns,
  wines,
  work,
} from "./workflows-run-daten";

// How far the steps for entries reach: never further than whoever published the workflow, their token and the
// protection of the other base allow. The member manages both bases, the colleague the one with the wines.
vi.mock("@/lib/db", async () => import("./psql-db"));

let shop: Shop;
const find = (): Step => ["find", "entry.search", { tableId: shop.table.id }];
const makes = (): Step => [
  "new",
  "entry.create",
  { tableId: shop.table.id, values: [set(shop.table.name, "Neu")] },
];
const change = (): Step => [
  "change",
  "entry.change",
  { entries: "find.entries", values: [set(shop.field.amount, 1)] },
];
const link = (): Step => [
  "link",
  "entry.link",
  {
    ...{ entries: "find.entries", fieldId: shop.field.wines, mode: "add" },
    targets: { data: "start.entry" },
  },
];
const remove = (entries = "find.entries"): Step => [
  "delete",
  "entry.delete",
  { entries },
];

/** Sets a field of each entry, one at a time. */
const setOne = (): Workflow =>
  flow(
    [
      ["start", "entry.created", { tableId: wines.id }],
      find(),
      ["loop", "flow.each", { list: "find.entries" }],
      [
        "one",
        "entry.set_field",
        {
          ...{ entry: "loop.item", fieldId: shop.field.amount },
          value: 1,
        },
      ],
    ],
    "start > find",
    "find > loop",
    "loop.each > one",
  );

/** What publishing says: the step that is refused and why, or that it worked. */
async function told(document: Workflow, who = member): Promise<string> {
  const { workflow } = got(
    await createWorkflow(who, base, { document }),
    "created",
  );
  const done = await publishWorkflow(who, base, workflow.id, workflow.version);
  return done.status === "unusable"
    ? `${done.stepId}: ${done.message}`
    : done.status;
}
/** Carries it out after something has changed since it was published. */
async function runs(
  document: Workflow,
  before: () => unknown,
  who = member,
): Promise<WorkflowState> {
  const of = await publish(document, base, who);
  await before();
  await addWine({ [wines.name]: "Riesling" });
  await work();
  return of;
}
const protect = (columns: string) =>
  admin(`UPDATE app.base SET ${columns} WHERE id = '${shop.place}';`);

beforeAll(async () => {
  await setUpRuns();
  shop = await setUpShop();
  await addedWith(line(makes()));
  reset();
}, 120_000);
afterEach(() => {
  reset();
  grant(shop.place, "colleague", null);
  protect("protection = 'none', restricted = false, archived_at = NULL");
});
afterAll(tearDownRuns);

describe("who publishes", () => {
  it("names only tables that they see, and writes only where they may", async () => {
    const all = [makes(), find()];
    for (const step of all) {
      expect(await told(line(step), colleague)).toBe(
        `${step[0]}: Not a table of this workspace that you see.`,
      );
    }
    grant(shop.place, "colleague", "project_viewer");
    expect(await told(line(find()), colleague)).toBe("published");
    const refused = [
      line(makes()),
      line(find(), change()),
      line(find(), link()),
      line(find(), remove()),
      setOne(),
    ];
    for (const document of refused) {
      expect(await told(document, colleague)).toMatch(/that you may edit\.$/);
    }
    grant(shop.place, "colleague", "project_editor");
    for (const document of refused) {
      expect(await told(document, colleague)).toBe("published");
    }
    protect("restricted = true");
    expect(await told(line(makes()), colleague)).toMatch(/^new: Only entries/);
    expect(await told(line(find()), colleague)).toBe("published");
  });

  it("names only fields that are there, and what they take and lead to", async () => {
    const { table, field } = shop;
    const searches = (...filter: object[]): Workflow =>
      line(["find", "entry.search", { tableId: table.id, filter }]);
    const creates = (...values: object[]): Workflow =>
      line(["new", "entry.create", { tableId: table.id, values }]);
    for (const document of [
      searches(when(wines.stock, "eq", 1)),
      searches(when(field.amount, "contains", "1")),
      searches(when(field.amount, "eq", "viel")),
      searches(when(field.state, "eq", wines.low)),
      searches(when(field.task, "eq", { data: "start.entry" })),
      searches(when(field.amount, "eq", { data: "start.entry" })),
      searches(when(field.paper, "eq", { data: "start.entry.name" })),
      searches(
        when(field.amount, "eq", {
          data: `start.entry.values.${field.amount}`,
        }),
      ),
      creates(set(wines.stock, 1)),
      creates(set(field.amount, "viel")),
      creates(set(field.double, { data: "start.day" })),
      creates(set(field.task, { data: "start.entry" })),
      creates(set(field.wines, [ids.member])),
      creates(set(field.paper, [ids.member])),
      line(find(), [
        "link",
        "entry.link",
        {
          ...{ entries: "find.entries", fieldId: field.amount, mode: "add" },
          targets: { data: "start.entry" },
        },
      ]),
    ]) {
      expect(await told(document), JSON.stringify(document.steps)).toMatch(
        /^(find|new|link): ./,
      );
    }
  });

  it("with a token does no more than it covers and may", async () => {
    const all = line(find(), change(), remove());
    expect(await told(all, agent)).toBe("published");
    // No token changes what it covers or may, so this stands for one that never did.
    const token = (columns: string) =>
      admin(
        `SET session_replication_role = replica;
         UPDATE app.api_token SET ${columns} WHERE id = '${agent.tokenId}';`,
      );
    const narrow = `workspace_ids = '{}', project_ids = '{${team.base}}'`;
    const wide = "workspace_ids = NULL, project_ids = NULL, can_delete = true";
    const before = standing(shop.table);
    try {
      token("can_delete = false");
      expect(await told(all, agent)).toBe("delete: The token may not delete.");
      token(narrow);
      expect(await told(line(find()), agent)).toMatch(/^find: Not a table/);

      reset();
      token(wide);
      const undeleted = await runs(
        line(find(), remove()),
        () => token("can_delete = false"),
        agent,
      );
      expectRuns(undeleted, "failed not_editable");
      for (const step of [find(), makes()]) {
        token(wide);
        reset();
        const of = await runs(line(step), () => token(narrow), agent);
        expectRuns(of, "failed table_unavailable");
      }
    } finally {
      token(wide);
    }
    expect(standing(shop.table)).toBe(before);
  });
});

describe("a run", () => {
  it("writes nothing once its token may only read in bases", async () => {
    const level = (bases: string) =>
      admin(
        `SET session_replication_role = replica;
         UPDATE app.api_token SET bases_level = '${bases}' WHERE id = '${agent.tokenId}';`,
      );
    const before = standing(shop.table);
    try {
      for (const document of [
        setOne(),
        line(makes()),
        line(find(), change()),
        line(find(), link()),
        line(find(), remove()),
      ]) {
        level("manage");
        const of = await runs(document, () => level("read"), agent);
        expectRuns(of, "failed not_editable");
        reset();
      }
      const reads = await runs(line(find()), () => undefined, agent);
      expectRuns(reads, "done");
    } finally {
      level("manage");
    }
    expect(standing(shop.table)).toBe(before);
  });

  it("fails at the step that its account may not do any more", async () => {
    const before = standing(shop.table);
    const role = (key: string | null) => () =>
      grant(shop.place, "colleague", key);
    for (const [document, lost, reason] of [
      [line(makes()), role("project_viewer"), "not_editable"],
      [line(makes()), role(null), "table_unavailable"],
      [line(find()), role(null), "table_unavailable"],
      [line(find(), change()), role("project_viewer"), "not_editable"],
      [line(find(), link()), role("project_viewer"), "not_editable"],
      [line(find(), remove()), role("project_viewer"), "not_editable"],
      [line(makes()), () => protect("restricted = true"), "not_editable"],
      [
        line(find(), change()),
        () => protect("restricted = true"),
        "not_editable",
      ],
      [line(makes()), () => protect("protection = 'locked'"), "base_locked"],
      [
        line(find(), link()),
        () => protect("protection = 'locked'"),
        "base_locked",
      ],
      [
        line(find(), remove()),
        () => protect("protection = 'locked'"),
        "base_locked",
      ],
      [
        line(makes()),
        () => protect("archived_at = now()"),
        "table_unavailable",
      ],
    ] as const) {
      grant(shop.place, "colleague", "project_editor");
      const of = await runs(document, lost, colleague);
      expectRuns(of, `failed ${reason}`);
      reset();
      protect("protection = 'none', restricted = false, archived_at = NULL");
    }
    expect(standing(shop.table)).toBe(before);
  });

  it("only reads what is locked or restricted", async () => {
    const of = await runs(line(find()), () =>
      protect("protection = 'locked', restricted = true"),
    );
    expectRuns(of, "done");
  });

  it("sets off no workflow of the other base", async () => {
    const other = await publish(
      flow(
        [
          ["start", "entry.created", { tableId: shop.table.id }],
          [
            "tell",
            "notification.send",
            { to: ids.member, about: "start.entry" },
          ],
        ],
        "start > tell",
      ),
      { kind: "base", id: shop.place },
    );
    const { of } = await addedWith(line(makes()));
    expectRuns(of, "done");
    expectRuns(other);
  });
});

describe("another manager", () => {
  it("learns neither the table nor an entry that they do not see, and keeps them", async () => {
    const { of } = await addedWith(line(find(), makes()));
    const shown = got(await getWorkflow(colleague, base, of.id), "ok");
    const tables = shown.document.steps.map(({ settings }) => settings.tableId);
    expect(tables).toEqual([wines.id, null, null]);

    const { items } = got(
      await listWorkflowRuns(colleague, base, of.id, {
        ...{ limit: 1, after: null },
      }),
      "ok",
    );
    const { items: steps } = got(
      await listWorkflowRunSteps(colleague, base, of.id, items[0]!.id, {
        ...{ limit: 10, after: null },
      }),
      "ok",
    );
    const hidden = { type: "entry", state: "hidden", id: null, title: null };
    expect(steps.at(-1)!.data).toEqual({ entry: hidden });
    expect(JSON.stringify(steps)).not.toContain("Neu");

    got(
      await changeWorkflow(colleague, base, of.id, {
        ...{ version: shown.workflow.version, document: shown.document },
      }),
      "changed",
    );
    const own = got(await getWorkflow(member, base, of.id), "ok");
    expect(own.document.steps.at(-1)!.settings.tableId).toBe(shop.table.id);
  });
});
