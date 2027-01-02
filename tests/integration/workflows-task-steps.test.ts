import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createTask } from "@/lib/tasks";
import { createWorkflow } from "@/lib/workflows/operations";
import { testWorkflow } from "@/lib/workflows/test-run";
import { got } from "./bases-papierkorb-daten";
import { ids, sql, team, ws } from "./persoenlicher-bereich-daten";
import {
  at,
  chain,
  field,
  here,
  label,
  mine,
  option,
  projectsOf,
  read,
  section,
  sectionsOf,
  setUpTaskFields,
  startedBy,
  there,
  toldOf,
} from "./workflows-task-daten";
import {
  broughtBy,
  expectSteps,
  set,
  when,
  type Step,
} from "./workflows-entries-daten";
import {
  addTask,
  create,
  expectRuns,
  flow,
  limit,
  member,
  ordered,
  orders,
  project,
  reset,
  setUpRuns,
  START,
  tearDownRuns,
  work,
} from "./workflows-run-daten";
import { checksums } from "./workspace-reste";

// What workflows do with tasks: search, create, change, comment and move them, here set off by a new task of a project
// that has a field of every type, next to another project with lists of its own.
vi.mock("@/lib/db", async () => import("./psql-db"));

const known = {} as Record<"a" | "b" | "c" | "d" | "e" | "f", string>;
const search = (settings: Record<string, unknown> = {}, id = "find"): Step => [
  ...([id, "task.search", settings] as const),
];
const inProject = { projectId: team.project };
const all = { task: "start.task" };
/** Every field of a task that a step writes, but for the title. */
const everyField = () => [
  ...[set("status", here["In Arbeit"]), set("type", here.Fehler)],
  ...[set("priority", "high"), set("milestone", true)],
  ...[set("labels", [label.ideas]), set("assignee", ids.colleague)],
  ...[set("agent", mine), set("planned", "2091-03-01")],
  ...[
    set("deadline", "2091-03-02"),
    set(at("text"), { text: "Zu {{start.task.title}}" }),
  ],
  ...[set(at("number"), 7), set(at("date"), "2091-03-03")],
  ...[set(at("checkbox"), true), set(at("single_select"), option.red)],
  ...[set(at("multi_select"), [option.one, option.two])],
  set(at("person"), ids.member),
];
const everyValue = () => ({
  ...{ status: here["In Arbeit"], type: here.Fehler, priority: "high" },
  ...{ milestone: true, labels: [label.ideas], assignee: ids.colleague },
  ...{ agent: { id: mine }, planned: { date: "2091-03-01" } },
  deadline: { date: "2091-03-02" },
});
const everyCustomValue = (text: string) => ({
  ...{ [field.text]: text, [field.number]: 7, [field.date]: "2091-03-03" },
  ...{ [field.checkbox]: true, [field.single_select]: option.red },
  [field.multi_select]: [option.one, option.two],
  [field.person]: ids.member,
});

beforeAll(async () => {
  await setUpRuns();
  await setUpTaskFields();
  const inOrders = async (title: string, fields: object) =>
    got(await createTask(member, orders, { title, ...fields }), "created").task
      .id;
  known.a = await addTask("a", {
    ...{ priority: "high", type: here.Fehler, milestone: true },
    ...{ labels: [label.ideas], assignee: ids.member, agent: mine },
    planned: { date: "2091-01-10" },
    deadline: { at: "2091-01-10T23:30:00Z", timeZone: "Europe/Berlin" },
    customFields: {
      ...{ [field.text]: "Hallo Welt", [field.number]: 5 },
      ...{ [field.date]: "2091-02-01", [field.checkbox]: true },
      [field.single_select]: option.red,
      [field.multi_select]: [option.one, option.two],
      [field.person]: ids.member,
    },
  });
  known.b = await addTask("b", {
    ...{ status: here["In Arbeit"], labels: [label.ideas, label.urgent] },
    deadline: { date: "2091-01-10" },
    customFields: {
      ...{ [field.number]: 9, [field.checkbox]: false },
      ...{ [field.single_select]: option.blue },
      [field.multi_select]: [option.two],
    },
  });
  known.c = await addTask("c", { status: here.Erledigt });
  known.d = await inOrders("d", {});
  known.e = await inOrders("e", { status: there.Live, priority: "urgent" });
  known.f = await inOrders("f", { type: there.Fehler });
}, 120_000);
/** Without what the workflows have added, and with what is there from the beginning. */
const clean = () => {
  const kept = [known.d, known.e, known.f].map((id) => `'${id}'`).join(",");
  sql(
    `DELETE FROM app.task WHERE id IN (SELECT task_id FROM app.task_project WHERE project_id = '${orders}') AND id NOT IN (${kept})`,
  );
  sql(`DELETE FROM app.automation WHERE workspace_id = '${ws.own}'`);
};
afterEach(clean);
afterAll(async () => {
  limit(null);
  reset();
  await tearDownRuns();
});

describe("a search", () => {
  const found = (data: { tasks: { id: string }[] }) =>
    data.tasks
      .flatMap(
        ({ id }) =>
          Object.entries(known).find(([, one]) => one === id)?.[0] ?? [],
      )
      .join("");

  it("compares fields of every type with fixed values and with data", async () => {
    const title = { data: "start.task.title" };
    const empty = { data: "start.task.planned" };
    const searches: [string, Record<string, unknown>][] = [
      ["abc", inProject],
      ["def", { projectId: orders }],
      ["abcdef", {}],
      ["a", { filter: [when("title", "eq", "a")] }],
      ["bd", { filter: [when("title", "contains", "B", "d")] }],
      ["b", { filter: [when("title", "eq", title)] }],
      // A status of one list stands for those of others.
      ["adf", { filter: [when("status", "eq", here.Offen)] }],
      ["df", { filter: [when("status", "eq", there.Idee)], projectId: orders }],
      ["b", { filter: [when("status", "eq", here["In Arbeit"])] }],
      ["ce", { filter: [when("statusCategory", "eq", "done")] }],
      ["abdf", { filter: [when("statusCategory", "ne", "done")] }],
      ["af", { filter: [when("type", "eq", here.Fehler)] }],
      ["bcde", { filter: [when("type", "eq", null)] }],
      ["ae", { filter: [when("priority", "eq", "high", "urgent")] }],
      ["a", { filter: [when("milestone", "eq", true)] }],
      ["ab", { filter: [when("labels", "eq", label.ideas)] }],
      ["a", { filter: [when("labels", "ne", label.urgent, null)] }],
      ["cdef", { filter: [when("labels", "eq", null)] }],
      ["a", { filter: [when("assignee", "eq", ids.member)] }],
      ["bcdef", { filter: [when("assignee", "eq", null)] }],
      ["a", { filter: [when("agent", "eq", mine)] }],
      ["a", { filter: [when("planned", "lte", "2091-01-10")] }],
      ["bcdef", { filter: [when("planned", "eq", null)] }],
      ["ab", { filter: [when("deadline", "gt", { data: "start.day" })] }],
      ["a", { filter: [when("deadline", "gt", "2091-01-10T12:00:00Z")] }],
      ["a", { filter: [when(at("text"), "contains", "WELT")] }],
      ["bcdef", { filter: [when(at("text"), "ne", "Hallo Welt")] }],
      ["a", { filter: [when(at("number"), "lt", 9)] }],
      [
        "b",
        {
          filter: [
            when(at("number"), "eq", { data: `start.task.${at("number")}` }),
          ],
        },
      ],
      ["a", { filter: [when(at("date"), "gte", "2091-02-01")] }],
      ["b", { filter: [when(at("checkbox"), "eq", false)] }],
      ["a", { filter: [when(at("single_select"), "eq", option.red)] }],
      ["ab", { filter: [when(at("multi_select"), "eq", option.two)] }],
      ["a", { filter: [when(at("person"), "eq", ids.member)] }],
      // All of them, or one.
      [
        "",
        {
          filter: [
            when("priority", "eq", "high"),
            when("labels", "eq", label.urgent),
          ],
        },
      ],
      [
        "ab",
        {
          match: "any",
          filter: [
            when("priority", "eq", "high"),
            when("labels", "eq", label.urgent),
          ],
        },
      ],
      // Data that is empty is nothing that a field could be like.
      ["", { filter: [when("planned", "eq", empty)] }],
      ["abcdef", { filter: [when("planned", "ne", empty)] }],
      ["cba", { ...inProject, sort: [{ field: "title", descending: true }] }],
      ["eabcdf", { sort: [{ field: "priority", descending: true }] }],
      [
        "bac",
        { ...inProject, sort: [{ field: at("number"), descending: true }] },
      ],
    ];
    const { of } = await startedBy(
      chain(...searches.map(([, its], n) => search(its, `s${n}`))),
      "b",
      { customFields: { [field.number]: 9 }, status: here["In Prüfung"] },
    );
    expectRuns(of, "done");
    const none = (its: object) => ({ ...its, [team.project]: null });
    expect(
      searches.map(([, its], n) => [found(broughtBy(of, `s${n}`)), none(its)]),
    ).toEqual(searches.map(([want, its]) => [want, none(its)]));
  });

  it("reads as many as a repetition may have passes, and tells that there were more", async () => {
    const document = flow(
      [
        START,
        search({ projectId: orders, filter: [when("title", "ne", "x")] }),
        ["loop", "flow.each", { list: "find.tasks" }],
        create(
          "in",
          "{{loop.item.title}}, {{loop.item.statusCategory}}, {{find.count}}, {{find.more}}",
        ),
      ],
      "start > find",
      "find > loop",
      "loop.each > in",
    );
    limit({ steps: 100, passes: 2, runs: 100 });
    try {
      const { of } = await startedBy(document);
      expectRuns(of, "done");
      expect(broughtBy(of, "find")).toMatchObject({ count: 2, more: true });
      expect(ordered().slice(3)).toEqual([
        "d, Offen, 2, Ja",
        "e, Erledigt, 2, Ja",
      ]);
    } finally {
      limit(null);
    }
  });
});

describe("creating", () => {
  it("fills in every field, a description and a section, and hands the task on", async () => {
    const { of, task } = await startedBy(
      chain(
        [
          "new",
          "task.create",
          {
            ...{ projectId: team.project, title: "Neu: {{start.task.title}}" },
            description: `# {{start.task.title}}\n\nAb {{start.task.planned}}, ${"x".repeat(600)}`,
            ...{ values: everyField(), sectionId: section.doing },
          },
        ],
        create(
          "tell",
          `{{new.task.status}}, {{new.task.type}}, {{new.task.priority}}, {{new.task.labels}}, {{new.task.assignee}}, {{new.task.agent}}, {{new.task.${at("text")}}}, {{new.task.${at("number")}}}, {{new.task.${at("date")}}}, {{new.task.${at("checkbox")}}}, {{new.task.${at("single_select")}}}, {{new.task.${at("multi_select")}}}, {{new.task.${at("person")}}}`,
        ),
      ),
      "Auslöser",
      { planned: { date: "2091-04-01" } },
    );
    expectRuns(of, "done");
    const id = broughtBy(of, "new").task.id;
    const made = await read(id);
    expect(made).toMatchObject({ title: "Neu: Auslöser", ...everyValue() });
    expect(made.customFields).toEqual(everyCustomValue("Zu Auslöser"));
    expect(made.description).toMatch(/^# Auslöser\n\nAb 01\.04\.2091, x{600}$/);
    expect(sectionsOf(id)).toEqual(["In Arbeit"]);
    expect(toldOf(id)).toEqual(["created*", "section*"]);
    expect(ordered().at(-1)).toBe(
      "In Arbeit, Fehler, Hoch, Ideen, Konto colleague, Helfer, Zu Auslöser, 7, 03.03.2091, Ja, Rot, Eins, Zwei, Konto member",
    );
    expect((await read(task)).subtasks).toEqual([]);
  });

  it("takes what stands for a status and a type in the lists of the project, also from data", async () => {
    const { of } = await startedBy(
      chain(
        [
          "new",
          "task.create",
          {
            ...{ projectId: orders, title: "x" },
            values: [
              set("status", { data: "start.task.status" }),
              set("type", { data: "start.task.type" }),
              set("deadline", { data: "start.task.deadline" }),
            ],
          },
        ],
        [
          "below",
          "task.create_subtask",
          {
            ...{ parent: "new.task", title: "Darunter" },
            values: [set("status", there.Idee), set("priority", "low")],
            sectionId: section.store,
          },
        ],
      ),
      "Auslöser",
      {
        ...{ status: here["In Arbeit"], type: here.Fehler },
        deadline: { at: "2091-06-10T08:30:00.000Z", timeZone: "Europe/Berlin" },
      },
    );
    expectRuns(of, "done");
    const id = broughtBy(of, "new").task.id;
    const made = await read(id);
    expect(made).toMatchObject({
      ...{ status: there.Idee, type: there.Fehler },
      deadline: { at: "2091-06-10T08:30:00.000Z" },
    });
    const below = broughtBy(of, "below").task.id;
    expect(made.subtasks).toMatchObject([{ id: below, title: "Darunter" }]);
    expect(await read(below)).toMatchObject({ priority: "low" });
    expect(await projectsOf(below)).toEqual([orders]);
    expect(sectionsOf(below)).toEqual(["Lager"]);
  });
});

describe("changing", () => {
  it("is done for one task and for all that a search has found, or for none", async () => {
    const one = await addTask("Viele 1");
    const two = await addTask("Viele 2", { labels: [label.urgent] });
    const many = search({ filter: [when("title", "contains", "viele")] });
    const change = (id: string, tasks: string, ...values: object[]): Step => [
      ...([id, "task.change", { tasks, values }] as const),
    ];
    const { of, task } = await startedBy(
      chain(
        many,
        change("all", "find.tasks", ...everyField()),
        change("again", "find.tasks", ...everyField()),
        change(
          ...(["one", "start.task"] as const),
          set("title", { text: "{{start.task.title}}!" }),
          set("assignee", { data: "start.task.assignee" }),
          set("agent", null),
          set(at("number"), { data: "find.count" }),
        ),
        search({ filter: [when("title", "eq", "nie")] }, "none"),
        change("nothing", "none.tasks", set("priority", "low")),
      ),
      "Anfang",
      { assignee: ids.member, agent: mine },
    );
    expectRuns(of, "done");
    expectSteps(
      of,
      ...["find next done", "all next done", "again next done unchanged"],
      ...["one next done", "none next done nothing_found"],
      "nothing next done nothing_found",
    );
    for (const id of [one, two]) {
      const changed = await read(id);
      expect(changed).toMatchObject({ ...everyValue(), version: 2 });
      expect(changed.customFields).toEqual(everyCustomValue("Zu Anfang"));
      // As often as somebody who saves all of it at once.
      expect(toldOf(id).filter((told) => told === "status*")).toHaveLength(1);
    }
    expect(toldOf(one)).toEqual(
      expect.arrayContaining(["labels*", "agent*", `${at("person")}*`]),
    );
    expect(
      sql(
        `SELECT count(*) FROM app.job WHERE payload @> '{"event": "assignment", "assigneeId": "${ids.colleague}"}' AND payload ->> 'taskId' IN ('${one}', '${two}')`,
      ),
    ).toBe("2");
    expect(await read(task)).toMatchObject({
      ...{ title: "Anfang!", assignee: ids.member, agent: null },
      customFields: { [field.number]: 2 },
    });
  });

  it("gives tasks of several projects the status that stands for it in their lists", async () => {
    const mixed = search({ filter: [when("title", "contains", "liste")] });
    const first = await addTask("Liste 1");
    const second = got(
      await createTask(member, orders, { title: "Liste 2" }),
      "created",
    ).task.id;
    const { of } = await startedBy(
      chain(mixed, [
        "done",
        "task.change",
        {
          tasks: "find.tasks",
          values: [set("status", here.Erledigt), set("type", here.Fehler)],
        },
      ]),
    );
    expectRuns(of, "done");
    expect(await read(first)).toMatchObject({
      ...{ status: here.Erledigt, type: here.Fehler },
    });
    expect(await read(second)).toMatchObject({
      ...{ status: there.Erledigt, type: there.Fehler },
    });
  });

  it("changes a whole list in few statements", async () => {
    sql(`BEGIN;
SELECT set_config('buketz.acting_account', '${ids.member}', true);
CREATE TEMPORARY TABLE many ON COMMIT DROP AS SELECT gen_random_uuid() AS id, n FROM generate_series(1, 400) n;
INSERT INTO app.task_project (task_id, project_id, workspace_id) SELECT id, '${team.project}', '${ws.own}' FROM many;
INSERT INTO app.task (id, workspace_id, title, status_id) SELECT id, '${ws.own}', 'Masse ' || n, '${here.Offen}' FROM many;
COMMIT;`);
    try {
      const { of } = await startedBy(
        chain(
          search({ filter: [when("title", "contains", "masse")] }),
          [
            "all",
            "task.change",
            {
              tasks: "find.tasks",
              values: [set("priority", "low"), set(at("number"), 1)],
            },
          ],
          [
            "move",
            "task.move_to_section",
            {
              ...{ tasks: "find.tasks", projectId: team.project },
              sectionId: section.open,
            },
          ],
        ),
      );
      expectRuns(of, "done");
      expect(
        sql(
          `SELECT count(*) || ' ' || count(DISTINCT tp.position) FROM app.task t JOIN app.task_project tp ON tp.task_id = t.id
             JOIN app.field_value v ON v.task_id = t.id AND v.number_value = 1
            WHERE t.title LIKE 'Masse %' AND t.priority = 'low' AND t.version = 2 AND tp.section_id = '${section.open}'`,
        ),
      ).toBe("400 400");
    } finally {
      sql(
        `DELETE FROM app.task WHERE workspace_id = '${ws.own}' AND title LIKE 'Masse %'`,
      );
    }
  }, 120_000);
});

describe("a comment", () => {
  it("is one of the account, and a later step reads it", async () => {
    const { of, task } = await startedBy(
      chain(
        [
          "say",
          "task.comment",
          { ...all, text: "Neu: **{{start.task.title}}**" },
        ],
        create("tell", "{{say.comment.author}}: {{say.comment.text}}"),
      ),
    );
    expectRuns(of, "done");
    expect(ordered().at(-1)).toBe("Konto member: Neu: **Auslöser**");
    expect(
      sql(
        `SELECT body || ' ' || (token_name IS NULL) FROM app.task_comment WHERE task_id = '${task}' AND created_by = '${ids.member}'`,
      ),
    ).toBe("Neu: **Auslöser** true");
  });
});

describe("moving", () => {
  const into = (
    id: string,
    settings: object,
    type = "add_to_project",
  ): Step => [
    ...([id, `task.${type}`, { tasks: "start.task", ...settings }] as const),
  ];

  it("sets and empties the section in one of the projects of a task", async () => {
    const { of, task } = await startedBy(
      chain(
        into(
          "here",
          { ...inProject, sectionId: section.open },
          "move_to_section",
        ),
        into("there", { projectId: orders, sectionId: section.store }),
        into("again", { projectId: orders, sectionId: section.store }),
        into("none", inProject, "move_to_section"),
      ),
    );
    expectRuns(of, "done");
    expectSteps(
      of,
      ...["here next done", "there next done", "again next done unchanged"],
      "none next done",
    );
    expect(sectionsOf(task)).toEqual(["Lager"]);
    expect(await projectsOf(task)).toEqual([orders, team.project].sort());
  });

  it("takes along what is below, with the status that stands for it there", async () => {
    const { of, task } = await startedBy(
      chain(
        [
          "below",
          "task.create_subtask",
          { parent: "start.task", title: "Darunter" },
        ],
        search({ filter: [when("title", "eq", "Umzug", "Darunter")] }),
        into(
          "move",
          {
            ...{ tasks: "find.tasks", fromProjectId: team.project },
            ...{ projectId: orders, sectionId: section.store },
          },
          "move_to_project",
        ),
      ),
      "Umzug",
      { status: here.Erledigt, type: here.Fehler },
    );
    expectRuns(of, "done");
    const below = broughtBy(of, "below").task.id;
    for (const id of [task, below]) {
      expect(await projectsOf(id)).toEqual([orders]);
      expect(sectionsOf(id)).toEqual(["Lager"]);
    }
    expect(await read(task)).toMatchObject({
      ...{ status: there.Erledigt, type: there.Fehler },
    });
  });
});

describe("a test", () => {
  const everything = () => ({
    ...checksums(randomUUID(), ws.own, Object.values(ids)),
    jobs: sql(
      `SELECT count(*) FROM app.job WHERE payload::text ~ '${[...Object.values(ids), ws.own].join("|")}'`,
    ),
    numbers: sql(
      `SELECT string_agg(sequencename || ' ' || COALESCE(last_value, 0), ',' ORDER BY sequencename) FROM pg_sequences
        WHERE sequencename IN (${[team.project, orders].map((id) => `'task_number_${id.replaceAll("-", "")}'`).join(",")})`,
    ),
  });

  it("tells what each step would do and leaves nothing, also no short id", async () => {
    const about = await addTask("Probe");
    for (const title of ["Probe 1", "Probe 2"]) await addTask(title);
    const document = chain(
      search({ filter: [when("title", "eq", "Probe 1", "Probe 2")] }),
      [
        "new",
        "task.create",
        {
          ...{ projectId: team.project, title: "Neu" },
          ...{ description: "Text", values: everyField() },
        },
      ],
      ["below", "task.create_subtask", { parent: "new.task", title: "Tief" }],
      ["change", "task.change", { tasks: "find.tasks", values: everyField() }],
      ["say", "task.comment", { ...all, text: "Hallo" }],
      [
        "move",
        "task.move_to_project",
        {
          ...{ tasks: "start.task", fromProjectId: team.project },
          ...{ projectId: orders, sectionId: section.store },
        },
      ],
    );
    const made = got(
      await createWorkflow(member, project, { document }),
      "created",
    );
    await work();
    const { shortId } = await read(about);
    const before = everything();
    const tested = got(
      await testWorkflow(member, project, made.workflow.id, {
        ...{ type: "task", id: about },
      }),
      "tested",
    );
    expect(everything()).toEqual(before);
    expect(tested).toMatchObject({ outcome: "done", reason: null });
    const of = (stepId: string) =>
      tested.steps.find((step: { stepId: string }) => step.stepId === stepId)!;
    expect(of("find").data).toMatchObject({ count: 2, tasks: { count: 2 } });
    for (const [step, title] of [
      ["new", "Neu"],
      ["below", "Tief"],
    ] as const) {
      expect(of(step).data.task).toEqual({
        ...{ type: "task", state: "new", id: null, title },
      });
    }
    expect(of("say").data.comment).toMatchObject({ state: "new", id: null });
    // It goes to another project, where a number would be of this test alone.
    expect(of("move").uses.tasks).toMatchObject({ id: about, shortId });
  });
});
