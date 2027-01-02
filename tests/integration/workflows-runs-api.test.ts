import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApiTokenValue } from "@/lib/tokens/token";
import {
  admin,
  call,
  ids,
  ok,
  role,
  setRole,
  setUp,
  sql,
  team,
  tearDown,
  tokens,
  ws,
  type Name,
} from "./persoenlicher-bereich-daten";
import { waitFor } from "./stack";

// The runs of a workflow over the API: listed, read with their way, tested and let go on. With the worker of the stack.

const automating = createApiTokenValue();
const auto = { token: automating.token };
const foreign = createApiTokenValue();
const hidden = randomUUID();
const secret = randomUUID();
const project = `/projects/${team.project}`;

type Shown = { state: string; id: string | null; title: string | null };
type Run = {
  id: string;
  status: string;
  reason: string | null;
  message: string | null;
  trigger: string | null;
  object: Shown;
  durationMs: number | null;
  workflowVersion: number | null;
  version: number;
  failures: { stepId: string; pass: number[]; message: string }[];
};
type Step = {
  number: number;
  stepId: string;
  pass: number[];
  outlet: string | null;
  status: string;
  uses: Record<string, Shown>;
  data: Record<string, unknown>;
};
type Page<T> = { data: T[]; nextCursor: string | null };
type Workflow = { id: string; version: number };
type Failure = { error: { code: string; message: string } };

const get = <T>(path: string, who: Name | typeof auto = auto) =>
  ok<T>(call(who, "GET", path));
const failure = async (response: Promise<Response>, expected: number) => {
  const answer = await response;
  const body = (await answer.json()) as Failure;
  expect(answer.status, JSON.stringify(body)).toBe(expected);
  return body.error;
};

/** Adds a task and tells who is responsible for it. */
const two = (to: unknown = { data: "start.task.assignee" }) => ({
  version: 1,
  steps: [
    { id: "start", type: "task.created" },
    {
      id: "follow",
      type: "task.create",
      settings: { projectId: hidden, title: "Folge von {{start.task.title}}" },
    },
    {
      id: "tell",
      type: "notification.send",
      settings: { to, about: "follow.task" },
    },
  ],
  connections: [
    { from: "start", to: "follow" },
    { from: "follow", to: "tell" },
  ],
});
const publish = (document: object) =>
  ok<Workflow>(
    call(auto, "POST", `${project}/workflows`, { document, publish: true }),
    201,
  );
const addTask = async (title: string) =>
  (await ok(call("member", "POST", `${project}/tasks`, { title }), 201)).id;
/** The last run once it is over. */
const over = async ({ id }: Workflow) => {
  const page = await waitFor(
    () => get<Page<Run>>(`/workflows/${id}/runs?limit=1`),
    ({ data }) => ["done", "failed"].includes(data[0]?.status ?? ""),
    60_000,
  );
  return page.data[0]!;
};

beforeAll(() => {
  setUp();
  setRole("member", "project_manager", team.project);
  setRole("colleague", "project_manager", team.project);
  admin(`INSERT INTO app.project (id, workspace_id, name) VALUES ('${hidden}', '${ws.own}', 'Verborgen');
INSERT INTO app.place_member (place_id, workspace_id, kind, user_id, role_id) VALUES
  ('${hidden}', '${ws.own}', 'project', '${ids.member}', ${role("project_manager")}),
  ('${hidden}', '${ws.own}', 'project', '${ids.friend}', ${role("project_manager")});
INSERT INTO app.api_token (user_id, name, token_hash, prefix, can_automate) VALUES
  ('${ids.member}', 'Automat', '${automating.hash}', '${automating.displayPrefix}', true),
  ('${ids.outsider}', 'Fremd', '${foreign.hash}', '${foreign.displayPrefix}', true);
WITH t AS (INSERT INTO app.task_project (task_id, project_id, workspace_id) VALUES ('${secret}', '${hidden}', '${ws.own}') RETURNING task_id)
INSERT INTO app.task (id, workspace_id, title, status_id)
  SELECT task_id, '${ws.own}', 'Geheim', (SELECT id FROM app.task_status WHERE workspace_id = '${ws.own}' LIMIT 1) FROM t;`);
});
// One that is left would take part in the next test.
afterEach(() =>
  admin(`DELETE FROM app.automation WHERE workspace_id = '${ws.own}';`),
);
afterAll(tearDown);

describe("the runs of a workflow over the API", () => {
  it("tell their way, and the title of an object only to who may read it", async () => {
    const of = await publish(two());
    const id = await addTask("Anlass");
    const { id: runId } = await over(of);
    const path = `/workflows/${of.id}/runs/${runId}`;
    const run = await get<Run>(path);
    expect(run).toMatchObject({
      ...{ status: "done", reason: null, message: null },
      ...{ trigger: "task.created", workflowVersion: 1, failures: [] },
      object: { type: "task", state: "visible", id, title: "Anlass" },
    });
    expect(run.durationMs).toBeGreaterThanOrEqual(0);

    const { data } = await get<Page<Step>>(`${path}/steps`);
    expect(
      data.map(({ stepId, outlet, status }) => [stepId, outlet, status]),
    ).toEqual([
      ["start", "next", "done"],
      ["follow", "next", "done"],
      ["tell", "next", "done"],
    ]);
    expect(data[1]!.data.task).toMatchObject({
      ...{ state: "visible", title: "Folge von Anlass" },
    });
    expect(data[2]).toMatchObject({
      ...{ reason: "no_recipient", uses: { about: { state: "visible" } } },
    });
    // The colleague manages the workflow, but does not see the other project.
    const theirs = await ok<Page<Step>>(
      call("colleague", "GET", `${path}/steps`),
    );
    const nothing = { type: "task", state: "hidden", id: null, title: null };
    expect(theirs.data[0]!.data.task).toMatchObject({ title: "Anlass" });
    expect(theirs.data[1]!.data.task).toEqual(nothing);
    expect(theirs.data[2]!.uses.about).toEqual(nothing);
    expect(JSON.stringify(theirs)).not.toContain("Folge von");

    const first = await get<Page<Step>>(`${path}/steps?limit=2`);
    expect(first.data.map(({ stepId }) => stepId)).toEqual(["start", "follow"]);
    const rest = await get<Page<Step>>(
      `${path}/steps?limit=2&cursor=${first.nextCursor}`,
    );
    expect(rest).toMatchObject({
      ...{ data: [{ stepId: "tell" }], nextCursor: null },
    });
  });

  it("are listed the last one first, by pages and by their state", async () => {
    const of = await publish(two());
    // Switched off, so that the worker leaves them alone.
    await ok(
      call(auto, "POST", `/workflows/${of.id}/switch`, {
        ...{ active: false, version: of.version },
      }),
    );
    const runs = Object.fromEntries(
      ["old", "failed", "begun", "waits"].map((name) => [name, randomUUID()]),
    );
    const at = (id: string, rest: string) =>
      `INSERT INTO app.automation_run (id, automation_id, workspace_id, object_type, object_id, occasion, happened_at, ${rest.split(" | ")[0]})
        VALUES ('${id}', '${of.id}', '${ws.own}', 'task', '${secret}', 'event:${randomUUID()}', now(), ${rest.split(" | ")[1]});`;
    admin(
      [
        at(runs.old!, "status, finished_at | 'done', now()"),
        at(
          runs.failed!,
          "status, reason, finished_at, began_at, number | 'failed', 'no_date', now(), now() - interval '3 seconds', 1",
        ),
        at(
          runs.begun!,
          "next_attempt_at, began_at, number, next_step | now() + interval '1 day', now(), 1, 'start'",
        ),
        at(
          runs.waits!,
          "next_attempt_at, wakes_at, began_at, number, next_step | now() + interval '1 day', now() + interval '1 day', now(), 1, 'start'",
        ),
      ].join("\n"),
    );
    const list = (query: string, who: Name | typeof auto = auto) =>
      get<Page<Run>>(`/workflows/${of.id}/runs?${query}`, who);
    const all = await list("limit=100&fields=id,status,durationMs,trigger");
    expect(all.data).toMatchObject([
      { id: runs.waits, status: "waiting", trigger: "task.created" },
      { id: runs.begun, status: "running" },
      { id: runs.failed, status: "failed", durationMs: 3000 },
      { id: runs.old, status: "done", durationMs: null, trigger: null },
    ]);
    const first = await list("limit=3");
    const second = await list(`limit=3&cursor=${first.nextCursor}`);
    expect(first.data).toHaveLength(3);
    expect(second.data.map(({ id }) => id)).toEqual([runs.old]);
    expect((await list("status=failed")).data).toMatchObject([
      {
        id: runs.failed,
        message: "There is no date that the run could wait for.",
        object: { state: "visible", title: "Geheim" },
      },
    ]);
    expect((await list("status=queued")).data).toEqual([]);
    expect(JSON.stringify(await list("limit=100", "colleague"))).not.toContain(
      "Geheim",
    );
    await failure(
      call(auto, "GET", `/workflows/${of.id}/runs?status=lost`),
      400,
    );
  });

  it("are there for nobody else", async () => {
    const of = await publish(two());
    await addTask("Fremde");
    const { id: runId, version } = await over(of);
    const other = await publish(two());
    for (const path of ["/runs", `/runs/${runId}`, `/runs/${runId}/steps`]) {
      expect(
        (await call("admin", "GET", `/workflows/${of.id}${path}`)).status,
        path,
      ).toBe(404);
      await failure(call("outsider", "GET", `/workflows/${of.id}${path}`), 404);
      if (path !== "/runs") {
        // Of another workflow.
        await failure(call(auto, "GET", `/workflows/${other.id}${path}`), 404);
      }
    }
    for (const [path, body] of [
      [`/runs/${runId}/repeat`, { version }],
      ["/test", { object: { type: "task", id: team.task } }],
    ] as const) {
      const ask = (who: Name | typeof auto) =>
        call(who, "POST", `/workflows/${of.id}${path}`, body);
      await failure(ask({ token: foreign.token }), 404);
      // Its token lacks the right.
      await failure(ask({ token: tokens.member.token }), 403);
    }
    await failure(
      call(auto, "POST", `/workflows/${of.id}/runs/${runId}/repeat`, {
        version,
      }),
      409,
    );
  });

  it("go on after a failure, once for each", async () => {
    const of = await publish(two(ids.member));
    setRole("member", "project_viewer", hidden);
    let run: Run;
    try {
      await addTask("Nochmal");
      run = await over(of);
    } finally {
      setRole("member", "project_manager", hidden);
    }
    expect(run).toMatchObject({ status: "failed" });
    const path = `/workflows/${of.id}/runs/${run.id}`;
    const failed = await get<Run>(path);
    expect(failed.failures).toMatchObject([
      { stepId: "follow", pass: [], reason: "project_unavailable" },
    ]);
    const repeat = () =>
      call(auto, "POST", `${path}/repeat`, { version: failed.version });
    const answers = await Promise.all([repeat(), repeat()]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await over(of)).toMatchObject({ id: run.id, status: "done" });
    const { data } = await get<Page<Step>>(`${path}/steps`);
    expect(data.map(({ stepId, status }) => [stepId, status])).toEqual([
      ["start", "done"],
      ["follow", "done"],
      ["tell", "done"],
    ]);
  });

  it("are tried out by a test, which takes the short id of a task too and leaves nothing", async () => {
    const of = await ok<Workflow>(
      call(auto, "POST", `${project}/workflows`, {
        document: two(ids.member),
      }),
      201,
    );
    const id = await addTask("Probe");
    const shortId = sql(
      `SELECT p.code || '-' || n.number FROM app.task_number n JOIN app.project p ON p.id = n.project_id WHERE n.task_id = '${id}'`,
    );
    const count = () =>
      sql(
        `SELECT (SELECT count(*) FROM app.task WHERE workspace_id = '${ws.own}') || ' ' ||
                (SELECT count(*) FROM app.automation_run WHERE automation_id = '${of.id}')`,
      );
    const before = count();
    const test = (object: object) =>
      call(auto, "POST", `/workflows/${of.id}/test`, { object });
    const told = await ok<{
      outcome: string;
      source: string;
      steps: (Step & { texts: object })[];
    }>(test({ type: "task", id: shortId }));
    expect(told).toMatchObject({
      ...{ outcome: "done", source: "draft", stopReason: null },
      steps: [
        { stepId: "start", data: { task: { id, title: "Probe" } } },
        { stepId: "follow", texts: { title: "Folge von Probe" } },
        { stepId: "tell", uses: { about: { state: "new", id: null } } },
      ],
    });
    expect(count()).toBe(before);
    expect(await failure(test({ type: "entry", id }), 400)).toMatchObject({
      field: "object.type",
    });
  });
});
