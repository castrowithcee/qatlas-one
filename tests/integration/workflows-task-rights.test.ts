import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createSection, createTask } from "@/lib/tasks";
import {
  changeWorkflow,
  createWorkflow,
  getWorkflow,
  publishWorkflow,
  type WorkflowPlace,
  type WorkflowState,
} from "@/lib/workflows/operations";
import { listWorkflowRuns, listWorkflowRunSteps } from "@/lib/workflows/runs";
import type { Workflow } from "@/lib/workflows/schema";
import { got } from "./bases-papierkorb-daten";
import { admin, sql, team, ws } from "./persoenlicher-bereich-daten";
import { newProject } from "./status-lists-data";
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
  setUpTaskFields,
  startedBy,
  there,
} from "./workflows-task-daten";
import { grant, line, set, when, type Step } from "./workflows-entries-daten";
import {
  addTask,
  addWine,
  agent,
  base,
  colleague,
  create,
  expectRuns,
  flow,
  member,
  orders,
  project,
  publish,
  reset,
  setUpRuns,
  START,
  tearDownRuns,
  wines,
  work,
} from "./workflows-run-daten";

// How far the steps for tasks reach: never further than whoever published the workflow and their token. The member
// manages a third project, where the colleague is what each test says.
vi.mock("@/lib/db", async () => import("./psql-db"));

let hidden = "";
let secret = "";
let held = "";
const inHidden = () => ({ projectId: hidden });
const find = (): Step => ["find", "task.search", inHidden()];
const makes = (): Step => create("new", "Neu", hidden);
/** With more than a rule can give it, which would stop instead of failing. */
const fills = (): Step => [
  ...(["new", "task.create"] as const),
  { projectId: hidden, title: "Neu", values: [set("priority", "high")] },
];
const change = (): Step => [
  "change",
  "task.change",
  { tasks: "find.tasks", values: [set("priority", "high")] },
];
const place = (type: string, tasks = "start.task", more = {}): Step => [
  ...(["place", `task.${type}`, { tasks, ...inHidden(), ...more }] as const),
];
/** What the step does with each task that was found. */
const each = (type: string, settings: object): Workflow =>
  flow(
    [
      START,
      find(),
      ["loop", "flow.each", { list: "find.tasks" }],
      ["one", `task.${type}`, { ...settings }],
    ],
    "start > find",
    "find > loop",
    "loop.each > one",
  );
const comments = () => each("comment", { task: "loop.item", text: "Hallo" });
const below = () =>
  each("create_subtask", { parent: "loop.item", title: "Darunter" });

/** What publishing says: the step that is refused and why, or that it worked. */
async function told(
  document: Workflow,
  who = member,
  where: WorkflowPlace = project,
): Promise<string> {
  const { workflow } = got(
    await createWorkflow(who, where, { document }),
    "created",
  );
  const done = await publishWorkflow(who, where, workflow.id, workflow.version);
  return done.status === "unusable"
    ? `${done.stepId}: ${done.message}`
    : done.status;
}
/** Carries it out after something has changed since it was published. */
async function runs(
  document: Workflow,
  before: () => unknown,
  who = colleague,
): Promise<WorkflowState> {
  const of = await publish(document, project, who);
  await before();
  await addTask("Auslöser");
  await work();
  return of;
}
const as = (key: string | null) => grant(hidden, "colleague", key, "project");
const standing = () =>
  sql(
    `SELECT concat_ws(' ', count(*), sum(t.version), sum(tp.version), (SELECT count(*) FROM app.task_comment c WHERE c.task_id = '${held}'))
       FROM app.task t JOIN app.task_project tp ON tp.task_id = t.id WHERE tp.project_id = '${hidden}'`,
  );

beforeAll(async () => {
  await setUpRuns();
  await setUpTaskFields();
  hidden = newProject("Geheim", { member: "project_manager" });
  secret = got(
    await createSection(member, hidden, { name: "Versteckt" }),
    "created",
  ).section.id;
  held = got(
    await createTask(member, hidden, { title: "Verborgen" }),
    "created",
  ).task.id;
}, 120_000);
afterEach(() => {
  reset();
  as(null);
  admin(
    `UPDATE app.project SET archived_at = NULL, sharing = 'editors' WHERE id = '${hidden}';`,
  );
});
afterAll(tearDownRuns);

describe("who publishes", () => {
  it("names only projects that they see, and writes only where they may", async () => {
    const writing = () => [
      chain(makes()),
      chain(find(), change()),
      comments(),
      below(),
      chain(place("move_to_section")),
      chain(place("add_to_project")),
      chain(
        place("move_to_project", "start.task", {
          fromProjectId: team.project,
        }),
      ),
      chain(
        find(),
        place("move_to_project", "find.tasks", {
          ...{ fromProjectId: hidden, projectId: orders },
        }),
      ),
    ];
    expect(await told(chain(find()), colleague)).toBe(
      "find: Not a project of this workspace that you see.",
    );
    for (const document of writing()) {
      expect(await told(document, colleague)).toMatch(
        /^(new|find|place): (Only|Not) a project/,
      );
    }
    as("project_viewer");
    expect(await told(chain(find()), colleague)).toBe("published");
    for (const document of writing()) {
      expect(
        await told(document, colleague),
        JSON.stringify(document.steps),
      ).toMatch(/^(new|change|one|place): Only a /);
    }
    as("project_commenter");
    expect(await told(comments(), colleague)).toBe("published");
    as("project_editor");
    for (const document of writing()) {
      expect(
        await told(document, colleague),
        JSON.stringify(document.steps),
      ).toBe("published");
    }
    admin(
      `UPDATE app.project SET sharing = 'managers' WHERE id = '${hidden}';`,
    );
    expect(await told(chain(place("add_to_project")), colleague)).toBe(
      "place: Only a project whose tasks you may add to others and take out.",
    );
  });

  it("names only fields, entries and sections that are there", async () => {
    const searches = (...filter: object[]): Workflow =>
      chain(["it", "task.search", { projectId: team.project, filter }]);
    const creates = (...values: object[]): Workflow =>
      chain([
        "it",
        "task.create",
        { projectId: team.project, title: "x", values },
      ]);
    const changes = (...values: object[]): Workflow =>
      chain(["it", "task.change", { tasks: "start.task", values }]);
    const moves = (settings: object, type = "move_to_section"): Workflow =>
      chain(["it", `task.${type}`, { tasks: "start.task", ...settings }]);
    for (const document of [
      searches(when(at("elsewhere"), "eq", "x")),
      searches(when(at("number"), "contains", "1")),
      searches(when(at("number"), "eq", "viel")),
      searches(when(at("single_select"), "eq", option.one)),
      searches(when("status", "eq", mine)),
      searches(when("priority", "eq", "viel")),
      searches(when("planned", "lt", "bald")),
      searches(when("title", "eq", { data: "start.task" })),
      chain([
        "it",
        "task.search",
        { projectId: orders, sort: [{ field: at("number") }] },
      ]),
      creates(set(at("elsewhere"), "x")),
      creates(set(at("number"), "viel")),
      creates(set("status", there.Live)),
      creates(set("labels", [here.Fehler])),
      creates(set("assignee", mine)),
      creates(set("agent", label.ideas)),
      creates(set("deadline", "bald")),
      creates(set("assignee", { data: "start.task" })),
      changes(set("title", " ")),
      changes(set(at("single_select"), option.one)),
      moves({ projectId: team.project, sectionId: section.store }),
      moves({ projectId: orders, sectionId: section.open }, "add_to_project"),
      moves({ fromProjectId: orders, projectId: orders }, "move_to_project"),
      chain([
        "it",
        "task.create",
        { projectId: orders, title: "x", sectionId: section.open },
      ]),
    ]) {
      expect(await told(document), JSON.stringify(document.steps[1])).toMatch(
        /^it: ./,
      );
    }
  });

  it("with a token does no more than it covers and may", async () => {
    // No token changes what it covers or may, so this stands for one that never did.
    const token = (columns: string) =>
      admin(
        `SET session_replication_role = replica;
         UPDATE app.api_token SET ${columns} WHERE id = '${agent.tokenId}';`,
      );
    const wide =
      "workspace_ids = NULL, project_ids = NULL, projects_level = 'manage'";
    const narrow = `workspace_ids = '{}', project_ids = '{${team.project},${team.base}}'`;
    const level = (name: string) => `projects_level = '${name}'`;
    const change = line(
      ["find", "task.search", { projectId: hidden }],
      [
        "change",
        "task.change",
        { tasks: "find.tasks", values: [set("priority", "low")] },
      ],
    );
    const inBase = async (document: Workflow, columns: string) => {
      token(wide);
      const of = await publish(document, base, agent);
      token(columns);
      await addWine({ [wines.name]: "Riesling" });
      await work();
      return of;
    };
    const before = standing();
    try {
      token(level("read"));
      expect(await told(change, agent, base)).toBe(
        "change: The token may not change tasks.",
      );
      token(narrow);
      expect(await told(change, agent, base)).toMatch(/^find: Not a project/);

      expectRuns(await inBase(change, level("read")), "failed not_editable");
      reset();
      expectRuns(await inBase(change, narrow), "failed project_unavailable");
      reset();
      expectRuns(
        await inBase(line(create("new", "Neu", hidden)), level("comment")),
        "failed not_editable",
      );
      reset();
      admin(
        `UPDATE app.project SET sharing = 'managers' WHERE id = '${hidden}';`,
      );
      token(wide);
      expectRuns(
        await runs(
          chain(place("add_to_project")),
          () => token(level("edit")),
          agent,
        ),
        "failed not_editable",
      );
      expect(standing()).toBe(before);

      // It enters and takes out no agent that it is not itself.
      token(wide);
      reset();
      const agentOf = { data: "start.task.agent" };
      const entering = chain([
        "new",
        "task.create",
        {
          ...{ projectId: team.project, title: "Neu" },
          values: [set("agent", agentOf)],
        },
      ]);
      const taking = chain([
        "take",
        "task.change",
        { tasks: "start.task", values: [set("agent", null)] },
      ]);
      const fields = { agent: mine };
      const entered = await startedBy(entering, "Auslöser", fields, agent);
      expectRuns(entered.of, "failed value_unavailable");
      reset();
      const taken = await startedBy(taking, "Auslöser", fields, agent);
      expectRuns(taken.of, "failed not_editable");
      expect(await read(taken.task)).toMatchObject({ agent: { id: mine } });
    } finally {
      token(wide);
    }
  }, 120_000);
});

describe("a run", () => {
  it("fails at the step that its account may not do any more, and changes nothing", async () => {
    const before = standing();
    const view = () => as("project_viewer");
    const gone = () => as(null);
    const archived = () =>
      admin(
        `UPDATE app.project SET archived_at = now() WHERE id = '${hidden}';`,
      );
    for (const [document, lost, reason] of [
      [chain(fills()), view, "project_unavailable"],
      [chain(fills()), gone, "project_unavailable"],
      [chain(fills()), archived, "project_unavailable"],
      [chain(find()), gone, "project_unavailable"],
      [chain(find(), change()), view, "not_editable"],
      [comments(), view, "not_editable"],
      [below(), view, "not_editable"],
      [chain(place("add_to_project")), view, "not_editable"],
      [chain(place("add_to_project")), gone, "project_unavailable"],
      [chain(place("add_to_project")), archived, "project_unavailable"],
      [
        chain(find(), place("move_to_section", "find.tasks")),
        view,
        "not_editable",
      ],
      [
        chain(place("add_to_project", "start.task", { sectionId: secret })),
        () =>
          admin(
            `UPDATE app.project_section SET project_id = '${team.project}' WHERE id = '${secret}';`,
          ),
        "section_unavailable",
      ],
      [
        chain(place("move_to_section")),
        () => as("project_editor"),
        "not_in_project",
      ],
    ] as const) {
      as("project_editor");
      const of = await runs(document, lost);
      expectRuns(of, `failed ${reason}`);
      reset();
      admin(
        `UPDATE app.project SET archived_at = NULL WHERE id = '${hidden}';
UPDATE app.project_section SET project_id = '${hidden}' WHERE id = '${secret}';`,
      );
    }
    expect(standing()).toBe(before);
  }, 180_000);

  it("changes none of many tasks when one may not be changed", async () => {
    const one = await addTask("Beide");
    as("project_editor");
    const both = got(
      await createTask(member, hidden, { title: "Beide" }),
      "created",
    ).task.id;
    try {
      const of = await runs(
        chain(
          ["find", "task.search", { filter: [when("title", "eq", "Beide")] }],
          change(),
        ),
        () => as("project_viewer"),
      );
      expectRuns(of, "failed not_editable");
      expect(await read(one)).toMatchObject({ version: 1, priority: "none" });
    } finally {
      sql(`DELETE FROM app.task WHERE id IN ('${both}', '${one}')`);
    }
  });

  it("finds only tasks that its account sees", async () => {
    const search: Step = [
      "find",
      "task.search",
      { filter: [when("title", "eq", "Verborgen")] },
    ];
    const tell = create("tell", "{{find.count}}");
    const titles = () =>
      sql(
        `SELECT string_agg(t.title, ',') FROM app.task t JOIN app.task_project tp ON tp.task_id = t.id WHERE tp.project_id = '${orders}'`,
      );
    await startedBy(chain(search, tell), "Auslöser", {}, colleague);
    expect(titles()).toBe("0");
    reset();
    await startedBy(chain(search, tell));
    expect(titles()).toBe("1");
  });
});

describe("another manager", () => {
  it("learns neither the project, its section nor a task that they do not see, and keeps them", async () => {
    const { of } = await startedBy(
      chain(find(), [
        "new",
        "task.create",
        { projectId: hidden, title: "Nie gesehen", sectionId: secret },
      ]),
    );
    expectRuns(of, "done");
    const shown = got(await getWorkflow(colleague, project, of.id), "ok");
    expect(shown.document.steps.slice(1)).toMatchObject([
      { settings: { projectId: null } },
      { settings: { projectId: null, sectionId: null } },
    ]);
    const page = { limit: 10, after: null };
    const { items } = got(
      await listWorkflowRuns(colleague, project, of.id, page),
      "ok",
    );
    const told = got(
      await listWorkflowRunSteps(colleague, project, of.id, items[0]!.id, page),
      "ok",
    ).items;
    const task = { type: "task", state: "hidden", id: null, title: null };
    expect(told.at(-1)!.data).toEqual({ task });
    for (const secret of ["Nie gesehen", "Verborgen"]) {
      expect(JSON.stringify(told)).not.toContain(secret);
    }

    got(
      await changeWorkflow(colleague, project, of.id, {
        ...{ version: shown.workflow.version, document: shown.document },
      }),
      "changed",
    );
    const own = got(await getWorkflow(member, project, of.id), "ok");
    expect(own.document.steps.at(-1)!.settings).toMatchObject({
      ...{ projectId: hidden, sectionId: secret },
    });
    sql(
      `DELETE FROM app.task WHERE workspace_id = '${ws.own}' AND title = 'Nie gesehen'`,
    );
  });
});

describe("required fields", () => {
  const require = (isRequired: boolean) =>
    admin(
      `UPDATE app.project_field SET required = ${isRequired} WHERE project_id = '${team.project}' AND definition_id = '${field.number}';`,
    );
  const done = () => set("status", here.Erledigt);

  it("keep tasks from being done without them, and from being moved into the project", async () => {
    const empty = await addTask("Pflicht 1");
    const filled = await addTask("Pflicht 2", {
      customFields: { [field.number]: 1 },
    });
    const search: Step = [
      "find",
      "task.search",
      { filter: [when("title", "contains", "pflicht")] },
    ];
    const changing = (...values: object[]): Step => [
      ...(["it", "task.change", { tasks: "find.tasks", values }] as const),
    ];
    require(true);
    try {
      const refused = await startedBy(chain(search, changing(done())));
      expectRuns(refused.of, "failed missing_fields");
      for (const id of [empty, filled]) {
        expect(await read(id)).toMatchObject({ status: here.Offen });
      }
      reset();
      const one = await startedBy(
        chain(["it", "task.change", { tasks: "start.task", values: [done()] }]),
      );
      expectRuns(one.of, "failed missing_fields");
      reset();
      const made = await startedBy(
        chain([
          "it",
          "task.create",
          { projectId: team.project, title: "x", values: [done()] },
        ]),
      );
      expectRuns(made.of, "failed missing_fields");
      reset();
      const filling = await startedBy(
        chain(search, changing(done(), set(at("number"), 2))),
      );
      expectRuns(filling.of, "done");
      expect(await read(empty)).toMatchObject({ status: here.Erledigt });
      reset();

      const other = got(
        await createTask(member, orders, {
          ...{ title: "Draußen", status: there.Live },
        }),
        "created",
      ).task.id;
      const joining = await startedBy(
        chain(
          [
            "out",
            "task.search",
            { projectId: orders, filter: [when("title", "eq", "Draußen")] },
          ],
          [
            "it",
            "task.move_to_project",
            {
              ...{ tasks: "out.tasks", fromProjectId: orders },
              projectId: team.project,
            },
          ],
        ),
      );
      expectRuns(joining.of, "failed missing_fields");
      expect(await projectsOf(other)).toEqual([orders]);
    } finally {
      require(false);
      sql(
        `DELETE FROM app.task WHERE workspace_id = '${ws.own}' AND title LIKE 'Pflicht %'`,
      );
    }
  }, 120_000);
});
