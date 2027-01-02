import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  listAuditContents,
  listAuditLines,
  type AuditContent,
} from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { createBase, getBase } from "@/lib/bases";
import { createOwnBase } from "@/lib/bases/own";
import { hasWorkspacePermission } from "@/lib/permissions";
import { openPersonal } from "@/lib/personal";
import { createProject, getProject } from "@/lib/projects";
import { createOwnProject } from "@/lib/projects/own";
import { search } from "@/lib/search";
import { listChanges } from "@/lib/sync";
import { createTeamspace, getTeamspace } from "@/lib/teamspaces";
import {
  changeApiToken,
  changeToken,
  createApiToken,
  getActingToken,
  listApiTokens,
  type CreateApiTokenInput,
} from "@/lib/tokens";
import { gainKey } from "@/lib/tokens/gains";
import {
  TOKEN_AREAS,
  type TokenArea,
  type TokenLevel,
} from "@/lib/tokens/levels";
import type { WholeAreas } from "@/lib/tokens/scope";
import { createApiTokenValue } from "@/lib/tokens/token";
import {
  actor,
  admin,
  as,
  call,
  ids,
  ok,
  openSessions,
  pageRows,
  role,
  setRole,
  setUp,
  sql,
  status,
  team,
  tearDown,
  ws,
  type Name,
} from "./persoenlicher-bereich-daten";
import { psqlSession } from "./stack";

// Tokens that reach all places of an area in a workspace, also later ones, beside single places of the others. The
// member manages the places of the team and is in the other workspace as well. The operations run against the runtime
// role through psql-db.ts.
vi.mock("@/lib/db", async () => import("./psql-db"));
vi.mock("@/lib/auth/access", () => ({
  getSessionFor: (headers: Headers) => ({
    user: { id: headers.get("x-account") },
    session: { id: headers.get("x-account") },
  }),
}));

const run = randomUUID().slice(0, 8);
/** The personal area of the member. */
let area = "";

type Choice = Partial<Omit<CreateApiTokenInput, "areas">> & {
  areas?: Partial<WholeAreas>;
};
const levels = (level: TokenLevel, more: object = {}) => ({
  ...{ projects: level, knowledge: level, bases: level, ...more },
});
const input = (choice: Choice): CreateApiTokenInput => ({
  ...{ name: "Laptop", expiry: "never", levels: levels("manage") },
  // What a token has of these is no matter here, and the audit log tells only what is missing.
  rights: { delete: true, export: true, import: true },
  ...{ workspaceIds: [], projectIds: [], teamspaceIds: [], baseIds: [] },
  ...choice,
});
type Token = Required<Pick<Actor, "accountId" | "tokenId">> & { token: string };
async function create(choice: Choice, who: Name = "member"): Promise<Token> {
  const made = await createApiToken(as(who), input(choice));
  if (made.status !== "created") throw new Error(made.status);
  return {
    ...{ accountId: ids[who], tokenId: made.summary.id, token: made.token },
  };
}
const version = (token: Token) =>
  Number(
    sql(`SELECT version FROM app.api_token WHERE id = '${token.tokenId}'`),
  );
const change = (token: Token, choice: Choice, confirmed: string[] = []) =>
  changeApiToken(as("member"), token.tokenId, {
    ...{ ...input(choice), version: version(token), confirmed },
  });

type Kind = "project" | "teamspace" | "base";
const READ = { project: getProject, teamspace: getTeamspace, base: getBase };
/** Which of the places of a kind the token sees. */
const sees = async (token: Actor, kind: Kind, places: string[]) =>
  Promise.all(places.map(async (id) => (await READ[kind](token, id)) !== null));
/** A place of the team that the member manages and somebody else with them, or others, or one in the area of the member. */
function newPlace(
  kind: Kind,
  {
    workspace = ws.own,
    personal = false,
    of = ["member", "colleague", "outsider"] as Name[],
  } = {},
): string {
  const id = randomUUID();
  admin(`BEGIN;
INSERT INTO app.${kind} (id, workspace_id, name) VALUES ('${id}', '${workspace}', 'Später ${run}');
${
  personal
    ? `UPDATE app.place SET area_id = '${area}' WHERE id = '${id}';`
    : `INSERT INTO app.place_member (place_id, workspace_id, kind, user_id, role_id)
  SELECT '${id}', m.workspace_id, '${kind}', m.user_id, ${role("project_manager")} FROM app.workspace_member m
   WHERE m.workspace_id = '${workspace}' AND m.user_id IN (${of.map((n) => `'${ids[n]}'`).join(",")});`
}
COMMIT;`);
  return id;
}
const KINDS: readonly [TokenArea, Kind][] = [
  ["projects", "project"],
  ["knowledge", "teamspace"],
  ["bases", "base"],
];

beforeAll(async () => {
  setUp();
  admin(`INSERT INTO app.workspace_member (workspace_id, user_id, role_id) VALUES ('${ws.other}', '${ids.member}', ${role("member")});
INSERT INTO app.auth_two_factor (secret, backup_codes, user_id, verified) VALUES ('s', 'b', '${ids.owner}', true);
UPDATE app.auth_user SET two_factor_enabled = true WHERE id = '${ids.owner}';`);
  openSessions();
  for (const place of [team.project, team.teamspace, team.base]) {
    setRole("member", "project_manager", place);
  }
  const opened = await openPersonal(actor("member"), ws.own);
  if (opened.status !== "open") throw new Error(opened.status);
  area = opened.personal.id;
});
afterAll(tearDown);

describe("all places of an area", () => {
  it("take in every later one of that area, and none of the others", async () => {
    for (const [own, kind] of KINDS) {
      const token = await create({ areas: { [own]: [ws.own] } });
      for (const [other, otherKind] of KINDS) {
        const later = [
          newPlace(otherKind),
          ...(otherKind === "teamspace"
            ? []
            : [newPlace(otherKind, { personal: true })]),
        ];
        expect(
          await sees(token, otherKind, later),
          `${other} with ${own}`,
        ).toEqual(later.map(() => kind === otherKind));
        // The account itself sees all of them.
        expect(await sees(actor("member"), otherKind, later)).not.toContain(
          false,
        );
      }
    }
  });

  it("stand beside single places of the others", async () => {
    const second = newPlace("teamspace");
    const token = await create({
      areas: { projects: [ws.own] },
      teamspaceIds: [team.teamspace, second],
    });
    const project = newPlace("project");
    const teamspace = newPlace("teamspace");
    expect(await sees(token, "project", [team.project, project])).toEqual([
      ...[true, true],
    ]);
    expect(
      await sees(token, "teamspace", [team.teamspace, second, teamspace]),
    ).toEqual([true, true, false]);
    expect(await sees(token, "base", [team.base])).toEqual([false]);
  });

  it("are those of one workspace", async () => {
    const elsewhere = newPlace("project", { workspace: ws.other });
    const own = await create({ areas: { projects: [ws.own] } });
    const both = await create({
      ...{ areas: { projects: [ws.own, ws.other] } },
      baseIds: [team.base],
    });
    expect(await sees(own, "project", [team.project, elsewhere])).toEqual([
      ...[true, false],
    ]);
    expect(await sees(both, "project", [team.project, elsewhere])).toEqual([
      ...[true, true],
    ]);
    expect(await listChanges(own, ws.other, { after: null, limit: 1 })).toEqual(
      { status: "not_found" },
    );
  });

  it("are never more than the account has", async () => {
    const all = { projects: [ws.own], bases: [ws.own] };
    const guest = await create({ areas: all }, "guest");
    const invited = newPlace("project", { of: ["guest"] });
    expect(await sees(guest, "project", [team.project, invited])).toEqual([
      ...[false, true],
    ]);
    expect((await createProject(guest, ws.own, "Neu")).status).toBe(
      "forbidden",
    );
    const token = await create({ areas: all });
    const lost = newPlace("project");
    expect(await sees(token, "project", [lost])).toEqual([true]);
    admin(
      `DELETE FROM app.place_member WHERE place_id = '${lost}' AND user_id = '${ids.member}';`,
    );
    expect(await sees(token, "project", [lost])).toEqual([false]);
    // Of a workspace that the account is not in there is nothing to choose.
    expect(
      await createApiToken(
        as("colleague"),
        input({ areas: { projects: [ws.other] } }),
      ),
    ).toEqual({ status: "invalid_scope" });
  });

  it("leave out personal areas when asked to, also what moves into one", async () => {
    const choice = { areas: { projects: [ws.own], knowledge: [ws.own] } };
    const whole = await create(choice);
    const strict = await create({ ...choice, excludesPersonal: true });
    const moving = newPlace("project");
    const look = async (token: Token) => [
      ...(await sees(token, "project", [moving])),
      (await openPersonal(token, ws.own)).status,
    ];
    expect(await look(whole)).toEqual([true, "open"]);
    expect(await look(strict)).toEqual([true, "forbidden"]);
    admin(`SET session_replication_role = replica;
UPDATE app.place SET area_id = '${area}' WHERE id = '${moving}';
DELETE FROM app.place_member WHERE place_id = '${moving}';`);
    expect(await sees(actor("member"), "project", [moving])).toEqual([true]);
    expect(await look(whole)).toEqual([true, "open"]);
    expect(await look(strict)).toEqual([false, "forbidden"]);
  });

  it("have no single personal place beside the exclusion of all", async () => {
    const mine = newPlace("base", { personal: true });
    expect(
      await createApiToken(
        as("member"),
        input({
          ...{ areas: { projects: [ws.own] }, baseIds: [mine] },
          excludesPersonal: true,
        }),
      ),
    ).toEqual({ status: "invalid_scope" });
  });

  it("are the whole workspace when every area has them", async () => {
    const every = { projects: [ws.own], knowledge: [ws.own], bases: [ws.own] };
    const { tokenId } = await create({ areas: every });
    expect(
      sql(
        `SELECT workspace_ids, project_ids, all_projects_in || all_knowledge_in || all_bases_in FROM app.api_token WHERE id = '${tokenId}'`,
      ),
    ).toBe(`{${ws.own}}|{}|{}`);
  });

  it("end with the token, and keep its level and an assistant out", async () => {
    const id = async (set: string) => {
      const token = await create({ areas: { projects: [ws.own] } });
      admin(
        `SET session_replication_role = replica; UPDATE app.api_token SET ${set} WHERE id = '${token.tokenId}';`,
      );
      return token;
    };
    const none = await id("projects_level = 'none'");
    const over = await id("expires_at = now() - interval '1 minute'");
    const revoked = await id("revoked_at = now()");
    const assistant = await id(
      "client_id = 'https://claude.ai', assistant = 'claude', token_hash = 'assistant:' || id",
    );
    expect(await sees(assistant, "project", [team.project])).toEqual([true]);
    admin(
      `INSERT INTO app.workspace_setting (workspace_id, blocked_assistants) VALUES ('${ws.own}', '{claude}')
         ON CONFLICT (workspace_id) DO UPDATE SET blocked_assistants = '{claude}';`,
    );
    for (const token of [none, over, revoked, assistant]) {
      expect(await sees(token, "project", [team.project])).toEqual([false]);
      expect((await createProject(token, ws.own, "Neu")).status).toBe(
        "not_found",
      );
    }
    admin(
      `UPDATE app.workspace_setting SET blocked_assistants = '{}' WHERE workspace_id = '${ws.own}';`,
    );
    const reads = await create({
      ...{ areas: { projects: [ws.own] }, levels: levels("read") },
    });
    expect(await sees(reads, "project", [team.project])).toEqual([true]);
    expect((await createProject(reads, ws.own, "Neu")).status).toBe(
      "forbidden",
    );
  });
});

describe("a token with all places of an area", () => {
  it("makes places there at the level manage, and only there", async () => {
    const makes = async (token: Token) => [
      (await createProject(token, ws.own, `Neu ${run}`)).status,
      (await createTeamspace(token, ws.own, { name: `Neu ${run}` })).status,
      (await createBase(token, ws.own, { name: `Neu ${run}` })).status,
    ];
    for (const [i, [own]] of KINDS.entries()) {
      const areas = { [own]: [ws.own] };
      const expected = KINDS.map(() => "forbidden");
      const edits = { levels: levels("manage", { [own]: "edit" }) };
      expect(await makes(await create({ areas, ...edits })), own).toEqual(
        expected,
      );
      expected[i] = "created";
      expect(await makes(await create({ areas })), own).toEqual(expected);
    }
    // And sees what it has made.
    const token = await create({ areas: { bases: [ws.own] } });
    const made = await createBase(token, ws.own, { name: `Neu ${run}` });
    if (made.status !== "created") throw new Error(made.status);
    expect(await sees(token, "base", [made.base.id])).toEqual([true]);
  });

  it("makes places in the personal area only with access to that as well", async () => {
    const makes = async (choice: Choice) => {
      const token = await create(choice);
      return [
        (await createOwnProject(token, ws.own, `Neu ${run}`)).status,
        (await createOwnBase(token, ws.own, { name: `Neu ${run}` })).status,
      ];
    };
    const projects = { projects: [ws.own] };
    expect(await makes({ areas: projects })).toEqual([
      ...["forbidden", "forbidden"],
    ]);
    expect(await makes({ areas: projects, personalIds: [area] })).toEqual([
      ...["created", "forbidden"],
    ]);
    const more = { areas: { ...projects, knowledge: [ws.own] } };
    expect(await makes(more)).toEqual(["created", "forbidden"]);
    expect(await makes({ ...more, excludesPersonal: true })).toEqual([
      ...["forbidden", "forbidden"],
    ]);
  });

  it("has no right in the workspace as a whole, nor its templates, views and roles", async () => {
    const areas = { projects: [ws.own], knowledge: [ws.own] };
    const some = await create({ areas }, "owner");
    const whole = await create({ workspaceIds: [ws.own] }, "owner");
    const may = (token: Token) =>
      Promise.all(
        (
          [
            "projects.create",
            "bases.create",
            "workspace_settings.manage",
            "members.manage",
            "groups.manage",
            "places.manage",
          ] as const
        ).map((right) => hasWorkspacePermission(token, ws.own, right)),
      );
    expect(await may(some)).toEqual([true, ...Array(5).fill(false)]);
    expect(await may(whole)).toEqual(Array(6).fill(true));
    const custom = randomUUID();
    admin(
      `INSERT INTO app.role (id, workspace_id, level, key, name) VALUES ('${custom}', '${ws.own}', 'project', 'eigene', 'Eigene');`,
    );
    const open = (token: Token) =>
      psqlSession(
        "buketz_app",
        `BEGIN;
SELECT set_config('buketz.acting_account', '${token.accountId}', true), set_config('buketz.acting_token', '${token.tokenId}', true) \\g /dev/null
SELECT app.sees_template('${ws.own}', 'project'), app.token_manages_templates('${ws.own}', 'project'),
       app.token_covers_workspace('${ws.own}', '{project}'), app.acting_chat_level('${ws.own}') = 'none';
ROLLBACK;`,
      );
    expect(open(some)).toBe("f|f|f|t");
    expect(open(whole)).toBe("t|t|t|t");
    // Without a place of the team, where whoever manages one sees the roles that it can give.
    const roles = (token: Token) =>
      psqlSession(
        "postgres",
        `BEGIN;
DELETE FROM app.place WHERE workspace_id = '${ws.own}' AND area_id IS NULL AND kind <> 'personal';
SELECT set_config('buketz.acting_account', '${token.accountId}', true), set_config('buketz.acting_token', '${token.tokenId}', true) \\g /dev/null
SELECT count(*) FROM app.visible_roles() r WHERE r = '${custom}';
ROLLBACK;`,
      );
    expect(roles(some)).toBe("0");
    expect(roles(whole)).toBe("1");
  });

  it("finds later places and what is in them, and is told of them", async () => {
    const token = await create({ areas: { knowledge: [ws.own] } });
    const start = await listChanges(token, ws.own, { after: null, limit: 1 });
    if (start.status !== "ok") throw new Error(start.status);
    const teamspace = newPlace("teamspace");
    const project = newPlace("project");
    const page = { id: randomUUID(), place: teamspace, title: `Ahoi${run}` };
    const other = { id: randomUUID(), place: project, title: `Ahoi${run}` };
    admin(pageRows(ws.own, [page, other]));
    const found = async (who: Actor) =>
      (
        await search(who, {
          ...{ text: `Ahoi${run}`, limit: 10, after: null, counts: false },
          filter: {},
        })
      ).items.map((hit) => ("id" in hit ? hit.id : null));
    expect(await found(token)).toEqual([page.id]);
    expect((await found(actor("member"))).sort()).toEqual(
      [page.id, other.id].sort(),
    );
    const told = await listChanges(token, ws.own, {
      ...{ after: start.seq, limit: 100 },
    });
    if (told.status !== "ok") throw new Error(told.status);
    const places = told.items.map(({ id }) => id);
    expect(places).toContain(teamspace);
    expect(places).not.toContain(project);
  });

  it("reads the channels of its places, and no other of the chat", async () => {
    const chats = { areas: { projects: [ws.own] }, chat: "read" as const };
    const token = await create(chats);
    const [project, teamspace] = [newPlace("project"), newPlace("teamspace")];
    const open = randomUUID();
    admin(`INSERT INTO app.chat_channel (id, workspace_id, name, kind) VALUES ('${open}', '${ws.own}', 'offen-${run}', 'open');
INSERT INTO app.chat_channel (workspace_id, kind, place_id, name)
  SELECT p.workspace_id, 'place', p.id, 'Ort' FROM app.place p WHERE p.id IN ('${project}', '${teamspace}')
  ON CONFLICT DO NOTHING;`);
    const reads = ({ accountId, tokenId }: Token) =>
      psqlSession(
        "buketz_app",
        `BEGIN;
SELECT set_config('buketz.acting_account', '${accountId}', true), set_config('buketz.acting_token', '${tokenId}', true) \\g /dev/null
SELECT COALESCE(c.place_id, c.id) FROM app.chat_channel c
 WHERE c.id IN (SELECT app.readable_chat_channels()) AND COALESCE(c.place_id, c.id) IN ('${project}', '${teamspace}', '${open}');
ROLLBACK;`,
      )
        .split("\n")
        .filter(Boolean)
        .sort();
    expect(reads(token)).toEqual([project]);
    expect(
      reads(await create({ ...chats, areas: {}, workspaceIds: [ws.own] })),
    ).toEqual([project, teamspace, open].sort());
  });

  it("reaches a page or an app shared on its own by the area of its place", async () => {
    const teamspace = newPlace("teamspace", { of: ["colleague"] });
    const base = newPlace("base", { of: ["colleague"] });
    const page = randomUUID();
    const app = randomUUID();
    admin(pageRows(ws.own, [{ id: page, place: teamspace, title: "Einzeln" }]));
    admin(`INSERT INTO app.page_share (id, page_id, place_id, workspace_id, user_id, role_id)
  VALUES (gen_random_uuid(), '${page}', '${teamspace}', '${ws.own}', '${ids.member}', ${role("project_editor")});
INSERT INTO app.base_app (id, workspace_id, base_id, name, position) VALUES ('${app}', '${ws.own}', '${base}', 'App', 1);
INSERT INTO app.base_app_version (app_id, workspace_id, base_id, number, document, views, shown)
  VALUES ('${app}', '${ws.own}', '${base}', 1, '{}', '{}', '{}');
INSERT INTO app.base_app_access (id, workspace_id, base_id, app_id, user_id, level)
  VALUES (gen_random_uuid(), '${ws.own}', '${base}', '${app}', '${ids.member}', 'edit');`);
    const reached = ({ accountId, tokenId }: Token) =>
      psqlSession(
        "postgres",
        `BEGIN;
SELECT set_config('buketz.acting_account', '${accountId}', true), set_config('buketz.acting_token', '${tokenId}', true) \\g /dev/null
SELECT '${page}' IN (SELECT app.shared_pages('project.view')), (SELECT a.level FROM app.app_access('${app}') a);
ROLLBACK;`,
      );
    const all = { projects: [ws.own] };
    expect(reached(await create({ workspaceIds: [ws.own] }))).toBe("t|edit");
    expect(
      reached(await create({ areas: { ...all, knowledge: [ws.own] } })),
    ).toBe("t|");
    expect(reached(await create({ areas: { ...all, bases: [ws.own] } }))).toBe(
      "f|edit",
    );
    expect(reached(await create({ areas: all }))).toBe("f|");
  });

  it("lets a personal agent keep a task only where it reaches the project", async () => {
    const covers = ({ tokenId }: Token) =>
      sql(
        `SELECT app.agent_covers(t.agent_id, '${team.project}', '${ws.own}'), app.may_mention(t.user_id, t.id, '${ids.colleague}', '${team.task}', NULL),
                app.claim_holds('${team.task}', t.user_id, t.id, now() + interval '1 hour'), app.token_spans(t.id, '${team.project}')
           FROM app.api_token t WHERE t.id = '${tokenId}'`,
      );
    expect(covers(await create({ areas: { projects: [ws.own] } }))).toBe(
      "t|t|t|t",
    );
    expect(covers(await create({ areas: { bases: [ws.own] } }))).toBe(
      "f|f|f|f",
    );
  });
});

describe("a change of the areas", () => {
  it("asks for more, takes less at once, and tells the agent", async () => {
    const token = await create({ projectIds: [team.project] });
    const later = newPlace("project");
    const areas = { projects: [ws.own] };
    const asked = await change(token, { areas });
    expect(asked).toMatchObject({
      status: "needs_confirmation",
      gains: [
        {
          ...{ kind: "area", area: "projects", id: ws.own, personal: true },
        },
      ],
    });
    if (asked.status !== "needs_confirmation") throw new Error(asked.status);
    expect(await sees(token, "project", [later])).toEqual([false]);
    const start = await listChanges(token, ws.own, { after: null, limit: 1 });
    if (start.status !== "ok") throw new Error(start.status);
    const before = version(token);
    expect(
      await change(token, { areas }, asked.gains.map(gainKey)),
    ).toMatchObject({
      status: "changed",
      summary: {
        scope: { workspaces: [], projects: [], areas: { knowledge: [] } },
      },
    });
    expect(version(token)).toBe(before + 1);
    expect(await sees(token, "project", [later])).toEqual([true]);
    expect(
      await change(token, { areas, projectIds: [team.project] }),
    ).toMatchObject({ status: "changed" });
    expect(await sees(token, "project", [later, team.project])).toEqual([
      ...[false, true],
    ]);
    const told = await listChanges(token, ws.own, {
      ...{ after: start.seq, limit: 100 },
    });
    if (told.status !== "ok") throw new Error(told.status);
    expect(
      told.items.filter(({ id }) => id === later).map(({ kind }) => kind),
    ).toEqual(["access_gained", "access_lost"]);
  });

  it("names no workspace anew that keeps the assistant of a connection out", async () => {
    const connection = await create({ areas: { projects: [ws.other] } });
    admin(`SET session_replication_role = replica;
UPDATE app.api_token SET client_id = 'https://claude.ai', assistant = 'claude', token_hash = 'assistant:' || id, expires_at = NULL
 WHERE id = '${connection.tokenId}';
RESET session_replication_role;
INSERT INTO app.workspace_setting (workspace_id, blocked_assistants) VALUES ('${ws.own}', '{claude}'), ('${ws.other}', '{claude}')
  ON CONFLICT (workspace_id) DO UPDATE SET blocked_assistants = '{claude}';`);
    const wish = (areas: Choice["areas"]) =>
      changeToken(
        as("member"),
        connection.tokenId,
        {
          ...{ ...input({ areas }), expiry: undefined },
          version: version(connection),
        },
        true,
      );
    expect(await wish({ projects: [ws.other, ws.own] })).toEqual({
      status: "blocked_assistant",
    });
    // The one that it has already stays.
    expect(await wish({ projects: [ws.other] })).toMatchObject({
      status: "changed",
    });
    admin(
      `UPDATE app.workspace_setting SET blocked_assistants = '{}' WHERE workspace_id IN ('${ws.own}', '${ws.other}');`,
    );
  });

  it("is made by its person alone", async () => {
    const token = await create({ areas: { projects: [ws.own] } });
    const wide = `all_bases_in = '{${ws.own}}'`;
    const rows = (who: Name, by: Token | null) =>
      psqlSession(
        "buketz_app",
        `BEGIN;
SELECT set_config('buketz.acting_account', '${ids[who]}', true), set_config('buketz.acting_token', '${by?.tokenId ?? ""}', true) \\g /dev/null
WITH u AS (UPDATE app.api_token SET ${wide} WHERE id = '${token.tokenId}' RETURNING 1) SELECT count(*) FROM u;
ROLLBACK;`,
      );
    expect(rows("member", token)).toBe("0");
    expect(rows("colleague", null)).toBe("0");
    expect(rows("member", null)).toBe("1");
    // Not even by whoever owns the tables, without a person.
    expect(
      psqlSession(
        "postgres",
        `UPDATE app.api_token SET ${wide} WHERE id = '${token.tokenId}';`,
      ),
    ).toContain("restriction of a token cannot change");
  });

  it("keeps an area out of reach until the person takes it off", async () => {
    const areas = { projects: [ws.own, ws.other] };
    const token = await create({ areas });
    admin(
      `DELETE FROM app.workspace_member WHERE workspace_id = '${ws.other}' AND user_id = '${ids.member}';`,
    );
    const scopeOf = async () => {
      const listed = await listApiTokens(as("member"));
      if (listed.status !== "ok") throw new Error(listed.status);
      return listed.tokens.find(({ id }) => id === token.tokenId)!.scope!.areas
        .projects;
    };
    expect(await scopeOf()).toContainEqual({ id: ws.other, name: null });
    expect(await change(token, { areas })).toMatchObject({ status: "changed" });
    expect(
      await change(token, { areas: { ...areas, bases: [ws.other] } }),
    ).toEqual({ status: "invalid_scope" });
    const less = { areas: { projects: [ws.own] } };
    expect(await change(token, less)).toMatchObject({ status: "changed" });
    expect((await scopeOf()).map(({ id }) => id)).toEqual([ws.own]);
    expect(await change(token, { areas })).toEqual({ status: "invalid_scope" });
    admin(
      `INSERT INTO app.workspace_member (workspace_id, user_id, role_id) VALUES ('${ws.other}', '${ids.member}', ${role("member")});`,
    );
  });
});

describe("what tells of the areas", () => {
  it("is GET /api/v1/me and what a token does over the API", async () => {
    const areas = { projects: [ws.own] };
    const token = await create({ areas, teamspaceIds: [team.teamspace] });
    const workspace = { id: ws.own, name: expect.stringContaining("Privat 1") };
    const scope = {
      ...{ workspaces: [], projects: [], bases: [], personal: [] },
      areas: { projects: [workspace], knowledge: [], bases: [] },
      teamspaces: [expect.objectContaining({ id: team.teamspace })],
    };
    expect((await getActingToken(token))!.scope).toEqual(scope);
    const me = await ok<{ token: { scope: object } }>(
      call(token, "GET", "/me"),
    );
    expect(me.token.scope).toEqual(scope);
    const made = await ok(
      call(token, "POST", `/workspaces/${ws.own}/projects`, { name: "Neu" }),
      201,
    );
    expect(await status(call(token, "GET", `/projects/${made.id}`))).toBe(200);
    expect(
      await status(
        call(token, "POST", `/workspaces/${ws.own}/teamspaces`, {
          name: "Neu",
        }),
      ),
    ).toBe(403);
    expect(
      await status(call(token, "GET", `/workspaces/${ws.own}/audit-log`)),
    ).toBe(403);
  });

  it("is the audit log, with the single places of the other areas alone", async () => {
    const token = await create({
      ...{ areas: { projects: [ws.own], bases: [ws.other] } },
      ...{ teamspaceIds: [team.teamspace], personalIds: [] },
    });
    const only = await create({ areas: { bases: [ws.own] } });
    expect(
      await change(token, {
        areas: { projects: [ws.own] },
        teamspaceIds: [team.teamspace],
        projectIds: [team.project],
      }),
    ).toMatchObject({ status: "changed" });
    const read = async (workspace: string, who: Name) => {
      const reader = { accountId: ids[who] };
      const page = { limit: 100, after: null };
      const lines = await listAuditLines(reader, workspace, {
        ...{ actions: ["tokens"], ...page },
      });
      if (lines.status !== "ok") throw new Error(lines.status);
      const all: AuditContent[] = [];
      for (const { id } of lines.items) {
        const contents = await listAuditContents(reader, workspace, id, page);
        if (contents.status !== "ok") throw new Error(contents.status);
        all.push(...contents.items);
      }
      return (of: Token) => all.filter(({ id }) => id === of.tokenId);
    };
    const place = (id: string) => expect.objectContaining({ id });
    const own = await read(ws.own, "owner");
    const first = {
      ...{ readOnly: false, areas: ["projects"] },
      places: [place(team.teamspace)],
    };
    expect(own(token)).toHaveLength(2);
    expect(own(token)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ before: null, after: first }),
        expect.objectContaining({
          before: first,
          after: {
            readOnly: false,
            places: expect.arrayContaining([
              place(team.teamspace),
              place(team.project),
            ]),
          },
        }),
      ]),
    );
    expect(own(only)).toEqual([
      expect.objectContaining({
        after: { readOnly: false, areas: ["bases"], places: [] },
        hidden: false,
      }),
    ]);
    // Nothing tells one workspace that there is more in the other.
    expect(JSON.stringify(own(token))).not.toContain(ws.other);
  });
});

describe("a workspace that is deleted for good", () => {
  it("leaves the areas of a token without giving it more", async () => {
    const gone = randomUUID();
    admin(`INSERT INTO app.workspace (id, name) VALUES ('${gone}', 'Weg ${run}');
INSERT INTO app.workspace_member (workspace_id, user_id, role_id) VALUES ('${gone}', '${ids.member}', ${role("member")});`);
    const both = await create({
      areas: { projects: [gone, ws.own], bases: [gone] },
    });
    const only = await create({ areas: { knowledge: [gone] } });
    const beside = await create({
      ...{ areas: { projects: [gone] }, baseIds: [team.base] },
    });
    admin(`INSERT INTO app.deleted_workspace (workspace_id, deleted_at, purge_started_at) VALUES ('${gone}', now() - interval '31 days', now());
SELECT app.purge_workspace_tokens('${gone}');`);
    const left = ({ tokenId }: Token) =>
      sql(
        `SELECT workspace_ids, project_ids, all_projects_in, all_knowledge_in, all_bases_in FROM app.api_token WHERE id = '${tokenId}'`,
      );
    expect(left(both)).toBe(`{}|{}|{${ws.own}}|{}|{}`);
    expect(left(beside)).toBe(`{}|{${team.base}}|{}|{}|{}`);
    expect(left(only)).toBe("");
    const elsewhere = newPlace("project", { workspace: ws.other });
    expect(await sees(both, "project", [team.project, elsewhere])).toEqual([
      ...[true, false],
    ]);
    admin(`DELETE FROM app.deleted_workspace WHERE workspace_id = '${gone}';
DELETE FROM app.workspace WHERE id = '${gone}';`);
  });
});

describe("a token from before the areas", () => {
  /**
   * app.acting_token_covers as it was before them. Whatever a token could say then, it has to get the same answer now.
   */
  const BEFORE = `CREATE FUNCTION pg_temp.covered(t app.api_token, p uuid, ws uuid, perm text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1
   WHERE app.token_is_live(t.revoked_at, t.expires_at)
     AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR p = ANY (t.project_ids))
     AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, ws))
     AND (NOT t.excludes_personal
         AND t.projects_level = 'manage' AND t.knowledge_level = 'manage' AND t.bases_level = 'manage'
       OR EXISTS (
         SELECT 1 FROM app.place pl
          WHERE pl.id = p AND NOT (t.excludes_personal AND (pl.kind = 'personal' OR pl.area_id IS NOT NULL))
            AND CASE app.token_level(t, pl.kind) WHEN 'manage' THEN true WHEN 'none' THEN false
                  ELSE app.token_level(t, pl.kind) = ANY (ARRAY(SELECT l.level FROM app.levels_allowing(perm) l (level)))
                    AND NOT (perm = 'project.history' AND EXISTS (
                      SELECT 1 FROM app.project x WHERE x.id = p AND x.history_access = 'managers')) END)))
$$;`;

  it("reaches exactly what it reached, in every combination", () => {
    const personal = newPlace("project", { personal: true });
    const elsewhere = newPlace("project", { workspace: ws.other });
    const kept = newPlace("project");
    sql(
      `UPDATE app.project SET history_access = 'managers' WHERE id = '${kept}'`,
    );
    const list = (values: string[]) => `'{${values.join(",")}}'::uuid[]`;
    const scopes = [
      "NULL::uuid[], NULL::uuid[]",
      `${list([ws.own])}, ${list([])}`,
      `${list([])}, ${list([team.project, kept, area, team.base])}`,
      `${list([ws.other])}, ${list([team.teamspace, personal])}`,
    ];
    const places = [
      ...[team.project, team.teamspace, team.base, area],
      ...[personal, elsewhere, kept],
    ];
    // As such rows are: without a word on the areas.
    const out = psqlSession(
      "postgres",
      `BEGIN;
SET LOCAL session_replication_role = replica;
${BEFORE}
INSERT INTO app.workspace_setting (workspace_id, blocked_assistants) VALUES ('${ws.own}', '{claude}')
  ON CONFLICT (workspace_id) DO UPDATE SET blocked_assistants = '{claude}';
CREATE TEMP TABLE old AS
  WITH level (l) AS (SELECT unnest('{none,read,comment,edit,manage}'::text[]))
  SELECT gen_random_uuid() AS id, s.ws, s.pr, a.l AS a, b.l AS b, c.l AS c, e.excludes, k.client, k.over,
         o.old OR (a.l IN ('none', 'read') AND b.l IN ('none', 'read') AND c.l IN ('none', 'read')) AS reads
    FROM (VALUES ${scopes.map((scope) => `(${scope})`).join(",")}) s (ws, pr), level a, level b, level c,
         (VALUES (false), (true)) e (excludes), (VALUES (false), (true)) o (old),
         (VALUES (NULL, false), (NULL, true), ('claude', false), ('chatgpt', false)) k (client, over)
   WHERE NOT (a.l = 'none' AND b.l = 'none' AND c.l = 'none')
     AND (NOT o.old OR (a.l = 'manage' AND b.l = 'manage' AND c.l = 'manage'));
INSERT INTO app.api_token (id, user_id, agent_id, name, label, token_hash, prefix, read_only, workspace_ids, project_ids,
                           excludes_personal, projects_level, knowledge_level, bases_level, client_id, assistant, expires_at)
  SELECT o.id, '${ids.member}', (SELECT t.agent_id FROM app.api_token t WHERE t.user_id = '${ids.member}' LIMIT 1), 'privat',
         'Alt', CASE WHEN o.client IS NULL THEN '' ELSE 'assistant:' END || o.id, 'x', o.reads, o.ws, o.pr, o.excludes, o.a, o.b, o.c,
         'https://' || o.client, o.client, CASE WHEN o.over THEN now() - interval '1 day' END
    FROM old o;
SELECT set_config('buketz.acting_account', '${ids.member}', true) \\g /dev/null
CREATE FUNCTION pg_temp.compared() RETURNS TABLE (was boolean, now boolean) LANGUAGE plpgsql AS $$
DECLARE its uuid;
BEGIN
  -- Each in a statement of its own, which asks who acts only once.
  FOR its IN SELECT o.id FROM old o LOOP
    PERFORM set_config('buketz.acting_token', its::text, true);
    RETURN QUERY
      SELECT pg_temp.covered(t, p.id, p.workspace_id, v.perm),
             EXISTS (SELECT 1 FROM app.acting_token_covers(p.id, p.workspace_id, v.perm))
        FROM app.api_token t, app.place p,
             unnest('{project.view,project.comment,project.edit,project.manage,project.history}'::text[]) v (perm)
       WHERE t.id = its AND p.id = ANY (${list(places)});
  END LOOP;
END $$;
SELECT count(*), count(*) FILTER (WHERE c.was), count(*) FILTER (WHERE c.was <> c.now) FROM pg_temp.compared() c;
ROLLBACK;`,
    );
    const [all, reached, different] = out
      .split("\n")
      .at(-1)!
      .split("|")
      .map(Number);
    expect(out).not.toContain("ERROR");
    expect(different).toBe(0);
    expect(all).toBe(4 * 125 * 2 * 4 * places.length * 5);
    expect(reached).toBeGreaterThan(1000);
    expect(reached).toBeLessThan(all!);
  }, 240_000);

  it("keeps its workspace, its places and its rights", async () => {
    const value = createApiTokenValue();
    const id = randomUUID();
    admin(`INSERT INTO app.api_token (id, user_id, name, token_hash, prefix, workspace_ids, project_ids)
  VALUES ('${id}', '${ids.member}', 'Alt', '${value.hash}', '${value.displayPrefix}', '{${ws.own}}', '{}');`);
    const old = { accountId: ids.member, tokenId: id };
    expect((await getActingToken(old))!.scope!.areas).toEqual(
      Object.fromEntries(TOKEN_AREAS.map((own) => [own, []])),
    );
    for (const [, kind] of KINDS) {
      expect(await sees(old, kind, [newPlace(kind)])).toEqual([true]);
    }
    for (const right of ["projects.create", "bases.create"] as const) {
      expect(await hasWorkspacePermission(old, ws.own, right)).toBe(true);
      expect(await hasWorkspacePermission(old, ws.other, right)).toBe(false);
    }
  });
});
