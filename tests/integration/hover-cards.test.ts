import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkspaceAgent } from "@/lib/agents/workspace";
import { getPersonCard, getTaskCard } from "@/lib/hover-cards";
import {
  actor,
  admin,
  agent,
  ids,
  place,
  PRIVATE,
  SECRET,
  setUp,
  sql,
  tearDown,
  ws,
  type Name,
} from "./zugriff-uebersicht-daten";

// A card for a person or a task shows nothing that the viewer does not see elsewhere. The operations run against the
// runtime role through psql-db.ts; the team is that of the overview of access.
vi.mock("@/lib/db", async () => import("./psql-db"));
vi.mock("@/lib/auth/access", () => ({
  checkWorkspacePermission: (headers: Headers) => ({
    ok: true,
    session: { user: { id: headers.get("x-account") } },
  }),
}));

const task = {
  shared: randomUUID(),
  hidden: randomUUID(),
  both: randomUUID(),
  gone: randomUUID(),
};

const newTask = (id: string, title: string, places: string[]) =>
  `WITH assigned AS (
  INSERT INTO app.task_project (task_id, project_id, workspace_id)
    VALUES ${places.map((at) => `('${id}', '${at}', '${ws.own}')`).join(",")} RETURNING task_id)
INSERT INTO app.task (id, workspace_id, title, description, status_id, assignee_id)
  SELECT DISTINCT task_id, '${ws.own}'::uuid, '${title}', '## Ziel' || chr(10) || 'Erste Zeile',
         (SELECT id FROM app.task_status WHERE workspace_id = '${ws.own}' AND name = 'Offen'),
         '${ids.direct}'::uuid FROM assigned;`;

const card = (who: Name, about: Name | string) =>
  getPersonCard(
    actor(who),
    ws.own,
    about in ids ? ids[about as Name] : (about as string),
  );

beforeAll(() => {
  setUp();
  admin(`BEGIN;
${newTask(task.shared, "Offene Aufgabe", [place.project])}
${newTask(task.hidden, SECRET, [place.hidden])}
${newTask(task.both, "Zwei Projekte", [place.project, place.hidden])}
${newTask(task.gone, "Weg", [place.project])}
UPDATE app.task SET deleted_at = now(), deleted_with = id WHERE id = '${task.gone}';
COMMIT;`);
});
afterAll(tearDown);

describe("the card of a task", () => {
  it("tells status, assignee and the first lines to whoever reads the task", async () => {
    for (const who of [actor("direct"), actor("guest"), agent("direct")]) {
      expect(await getTaskCard(who, task.shared)).toMatchObject({
        title: "Offene Aufgabe",
        status: { name: "Offen" },
        assignee: "Konto direct",
        project: { id: place.project, name: "Projekt" },
        excerpt: "Ziel\nErste Zeile",
      });
    }
  });

  it("is none for a hidden, deleted or unknown task and for other workspaces", async () => {
    for (const [who, id] of [
      ["direct", task.hidden],
      ["direct", task.gone],
      ["direct", randomUUID()],
      ["direct", "x"],
      ["friend", task.shared],
      ["outsider", task.shared],
      ["instance", task.shared],
    ] as const) {
      expect(await getTaskCard(actor(who), id), `${who} ${id}`).toBeNull();
    }
  });

  it("never names a project that the viewer does not see", async () => {
    const found = await getTaskCard(actor("direct"), task.both);
    expect(found?.project?.id).toBe(place.project);
    expect(JSON.stringify(found)).not.toContain(SECRET);
  });
});

describe("the card of a person", () => {
  it("shows the address to whoever manages the members in person, and the own one", async () => {
    const mail = sql(
      `SELECT email FROM app.auth_user WHERE id = '${ids.grouped}'`,
    );
    for (const who of ["owner", "admin", "grouped"] as const) {
      expect((await card(who, "grouped"))?.email, who).toBe(mail);
    }
    for (const who of ["noTotp", "friend", "guest"] as const) {
      expect((await card(who, "grouped"))?.email, who).toBeNull();
    }
    expect(
      (await getPersonCard(agent("owner"), ws.own, ids.grouped))?.email,
    ).toBeNull();
  });

  it("tells role and groups, and offers a message only to somebody else", async () => {
    const found = await card("friend", "grouped");
    expect(found?.role).toBeTruthy();
    // A group shows only to whoever sees a place that it is in.
    expect(found?.groups).toEqual([]);
    expect((await card("direct", "grouped"))?.groups).toEqual(["Bearbeitung"]);
    expect(found?.canWrite).toBe(true);
    expect((await card("friend", "friend"))?.canWrite).toBe(false);
    expect(
      (await getPersonCard(agent("friend"), ws.own, ids.grouped))?.canWrite,
    ).toBe(false);
  });

  it("is for a guest only one of somebody who shares a place with it", async () => {
    expect(await card("guest", "direct")).not.toBeNull();
    expect(await card("guest", "friend")).toBeNull();
    expect(await card("fresh", "direct")).toBeNull();
    const own = await card("guest", "direct");
    expect(JSON.stringify(own)).not.toContain(PRIVATE);
  });

  it("is none for locked and deleted accounts, strangers and other workspaces", async () => {
    expect(await card("owner", "locked")).toBeNull();
    expect(await card("owner", "outsider")).toBeNull();
    expect(await card("owner", randomUUID())).toBeNull();
    expect(await card("outsider", "direct")).toBeNull();
    expect(await card("instance", "direct")).toBeNull();
    expect(
      await getPersonCard(actor("outsider"), ws.other, ids.direct),
    ).toBeNull();
    admin(`DELETE FROM app.auth_user WHERE id = '${ids.reader}';`);
    expect(await card("owner", "reader")).toBeNull();
  });

  it("names the owner of an agent of the workspace only to whoever manages the agents", async () => {
    const made = await createWorkspaceAgent(
      new Headers({ "x-account": ids.owner }),
      ws.own,
      { name: "Nachtlauf", responsibleId: ids.friend },
    );
    if (made.status !== "created") throw new Error(made.status);
    const account = sql(
      `SELECT user_id FROM app.agent WHERE id = '${made.id}'`,
    );
    expect(await card("owner", account)).toMatchObject({
      agent: true,
      owner: "Konto friend",
      email: null,
    });
    const seen = await card("direct", account);
    expect(seen?.owner ?? null).toBeNull();
  });
});
