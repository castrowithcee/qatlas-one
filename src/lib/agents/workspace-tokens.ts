import type { PoolClient } from "pg";
import type { Session } from "@/lib/auth/access";
import type { Actor } from "@/lib/auth/actor";
import { withActingAccount } from "@/lib/db";
import type { TokenLimits } from "@/lib/rate-limit/values";
import {
  ACCESS_NAMES,
  accessValues,
  AREAS,
  hasRoom,
  isStillSignedIn,
  LEVELS,
  lockAccountTokens,
  readExpiry,
  readInput,
  RIGHTS,
  selectScopeOptions,
  SUMMARY_COLUMNS,
  UUID,
  type ApiTokenSummary,
  type ChatLevel,
  type InputRefusal,
  type TokenExpiry,
  type TokenGain,
  type TokenLevels,
  type TokenRightsHeld,
} from "@/lib/tokens";
import { DEFAULT_TOKEN_EXPIRY } from "@/lib/tokens/expiry";
import { gainKey, gainsOf, type TokenRights } from "@/lib/tokens/gains";
import { TOKEN_AREAS, type TokenArea } from "@/lib/tokens/levels";
import { NO_AREAS } from "@/lib/tokens/scope";
import { createApiTokenValue } from "@/lib/tokens/token";
import { agentManager, type ManagementRefusal } from "./workspace";

/**
 * Tokens of the agents of a workspace. A token names every place it reaches, never the workspace as a whole. It gets only
 * those in which whoever creates it has every right of the agent, because its secret is theirs from then on, and whoever
 * extends it needs them as well. A role that the agent gets later, or a stronger one, goes by the same rule. The database
 * holds it, see the migration of the workspace agent tokens. What becomes of the creator later changes nothing.
 */

export type AgentTokenSummary = Omit<ApiTokenSummary, "excludesPersonal"> & {
  /** Gets the places in which the agent gets a role later, as far as its creator may do as much there. */
  followsAgent: boolean;
  /** The same for the places of these areas alone, empty with followsAgent. */
  followsAreas: TokenArea[];
  /** Whoever created it and knows its secret. */
  issuedBy: { id: string; name: string } | null;
  /** In how many places the agent has a role that this token does not reach. */
  unreachedPlaces: number;
};

const COLUMNS = `${SUMMARY_COLUMNS}, t.follows_agent AS "followsAgent",
  to_json(t.follows_areas) AS "followsAreas",
  (SELECT json_build_object('id', u.id, 'name', u.name) FROM auth_user u WHERE u.id = t.issued_by) AS "issuedBy",
  (SELECT count(*)::int FROM app.agent_places_in_reach(t.user_id, NULL) s
    WHERE s.place_id <> ALL (t.project_ids)) AS "unreachedPlaces"`;

/** With the account that the agent acts as, under the lock of its tokens, which is also that of its roles. */
async function withAgent<Result>(
  headers: Headers,
  workspaceId: string,
  agentId: string,
  run: (
    client: PoolClient,
    accountId: string,
    who: { actor: Actor; session: Session },
  ) => Promise<Result>,
): Promise<Result | { status: ManagementRefusal | "agent_not_found" }> {
  const who = await agentManager(headers, workspaceId);
  if (!who.ok) return { status: who.reason };
  if (!UUID.test(agentId)) return { status: "agent_not_found" };
  return withActingAccount<
    Result | { status: ManagementRefusal | "agent_not_found" }
  >(who.actor, async (client) => {
    const find = () =>
      client.query<{ accountId: string }>(
        `SELECT user_id AS "accountId" FROM agent
          WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [agentId, workspaceId],
      );
    const accountId = (await find()).rows[0]?.accountId;
    if (!accountId) return { status: "agent_not_found" };
    await lockAccountTokens(client, accountId);
    await client.query("SELECT app.lock_assignee($1)", [accountId]);
    if (!(await isStillSignedIn(client, who.session))) {
      return { status: "unauthenticated" };
    }
    // Deleted or no longer managed by the time the lock was free.
    if (!(await find()).rows[0]) return { status: "agent_not_found" };
    return run(client, accountId, who);
  });
}

export async function listAgentTokens(
  headers: Headers,
  workspaceId: string,
  agentId: string,
): Promise<
  | { status: "ok"; tokens: AgentTokenSummary[] }
  | { status: ManagementRefusal | "agent_not_found" }
> {
  return withAgent(headers, workspaceId, agentId, async (client, accountId) => {
    const { rows } = await client.query<AgentTokenSummary>(
      `SELECT ${COLUMNS} FROM api_token t WHERE t.user_id = $1 ORDER BY t.created_at DESC, t.id`,
      [accountId],
    );
    return { status: "ok" as const, tokens: rows };
  });
}

type PlaceRefusal =
  /** Names a place in which the agent has no role, or that the actor does not see. */
  | "invalid_scope"
  /** The actor or whoever created the token may do less in the place than the agent. */
  | "beyond_rights";

type Following = { followsAgent: boolean; followsAreas: TokenArea[] };
type ChosenPlaces = Following & { placeIds: string[] };

const AREA_OF: Partial<Record<string, TokenArea>> = {
  project: "projects",
  teamspace: "knowledge",
  base: "bases",
};

/**
 * What of the wish can be stored. placeIds null: every place of the agent that can be, also later ones, and so for each
 * area that is named. All of them are the same as null.
 */
async function choosePlaces(
  client: PoolClient,
  accountId: string,
  { placeIds: wanted, areas = [] }: Pick<AgentTokenInput, "placeIds" | "areas">,
  held: { tokenId: string; placeIds: string[] } | null = null,
): Promise<ChosenPlaces | { status: PlaceRefusal }> {
  const { rows } = await client.query<{
    id: string;
    reachable: boolean;
    seen: boolean;
    kind: string | null;
  }>(
    `SELECT s.place_id AS id, s.reachable, p.id IS NOT NULL AS seen, p.kind
       FROM app.agent_places_in_reach($1, $2) s LEFT JOIN place p ON p.id = s.place_id ORDER BY s.place_id`,
    [accountId, held?.tokenId ?? null],
  );
  const kept = held?.placeIds ?? [];
  const followsAreas = TOKEN_AREAS.filter((area) => areas.includes(area));
  if (wanted === null || followsAreas.length === TOKEN_AREAS.length) {
    const reachable = rows.filter((row) => row.reachable).map(({ id }) => id);
    return {
      placeIds: [...new Set([...kept, ...reachable])],
      followsAgent: true,
      followsAreas: [],
    };
  }
  const followed = rows.filter(
    ({ id, kind, reachable }) =>
      followsAreas.includes(AREA_OF[kind ?? ""]!) &&
      (reachable || kept.includes(id)),
  );
  const placeIds = [
    ...new Set([
      ...wanted.map((id) => id.toLowerCase()),
      ...followed.map(({ id }) => id),
    ]),
  ];
  for (const id of placeIds) {
    if (kept.includes(id)) continue;
    const place = rows.find((row) => row.id === id);
    if (!place?.seen) return { status: "invalid_scope" };
    if (!place.reachable) return { status: "beyond_rights" };
  }
  return { placeIds, followsAgent: false, followsAreas };
}

const follows = (token: Following, area: TokenArea) =>
  token.followsAgent || token.followsAreas.includes(area);

/** Whether the database refused what the rule for the tokens of an agent does not allow. */
const isBeyondRights = (error: unknown) =>
  error instanceof Error &&
  error.message.includes("the token would open more than its creator may do");

export type AgentTokenInput = {
  name: string;
  levels: TokenLevels;
  /** none without it. A channel that only some are in opens only while its creator is in it, see the migration. */
  chat?: ChatLevel;
  /** By default as for a new token of a person. Never automate, see COMMON_RIGHTS. */
  rights?: Omit<TokenRightsHeld, "automate">;
  /** Places in which the agent has a role. null: all of them, also later ones, as far as the rule allows. */
  placeIds: string[] | null;
  /** Areas of which the token gets all of them, also later ones, beside placeIds. */
  areas?: TokenArea[];
  limits?: TokenLimits;
  /** As for the token of a person: the default for a new one, and a changed one keeps its end. */
  expiry?: TokenExpiry;
};

/** What a form sends besides is not taken over. */
const readAgentInput = (input: AgentTokenInput) =>
  readInput({
    ...input,
    rights: input.rights && { ...input.rights, automate: false },
  });

export type CreateAgentTokenResult =
  | { status: "created"; token: string; summary: AgentTokenSummary }
  | InputRefusal
  | {
      status:
        ManagementRefusal | "agent_not_found" | PlaceRefusal | "limit_reached";
    };

/** The returned plain value is the only copy. The token may reach nothing yet, if the agent has no role so far. */
export async function createAgentToken(
  headers: Headers,
  workspaceId: string,
  agentId: string,
  input: AgentTokenInput,
): Promise<CreateAgentTokenResult> {
  const read = readAgentInput(input);
  if (!("ok" in read)) return read;
  const value = createApiTokenValue();
  return withAgent<CreateAgentTokenResult>(
    headers,
    workspaceId,
    agentId,
    async (client, accountId, { actor }) => {
      if (!(await hasRoom(client, accountId))) {
        return { status: "limit_reached" };
      }
      // In the time zone of whoever creates it, the agent has none.
      const ends = await readExpiry(
        client,
        actor.accountId,
        input.expiry ?? DEFAULT_TOKEN_EXPIRY,
      );
      if (ends === undefined) return { status: "invalid_expiry" };
      const places = await choosePlaces(client, accountId, input);
      if ("status" in places) return places;
      const { rows } = await client.query<AgentTokenSummary>(
        `INSERT INTO api_token AS t
           (user_id, agent_id, name, token_hash, prefix, read_only, workspace_ids, project_ids, excludes_personal,
            request_limit, change_limit, concurrency_limit, issued_by, follows_agent, ${ACCESS_NAMES}, expires_at,
            follows_areas)
         VALUES ($1, $2, $3, $4, $5, $6, '{}', $7::uuid[], true, $8, $9, $10, $11, $12,
                 $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::text[])
         RETURNING ${COLUMNS}`,
        [
          accountId,
          agentId,
          read.name,
          value.hash,
          value.displayPrefix,
          read.access.readOnly,
          places.placeIds,
          read.limits.requests,
          read.limits.changes,
          read.limits.concurrent,
          actor.accountId,
          places.followsAgent,
          ...accessValues(read.access),
          ends?.toISOString() ?? null,
          places.followsAreas,
        ],
      );
      return { status: "created", token: value.token, summary: rows[0]! };
    },
  );
}

export type ChangeAgentTokenInput = AgentTokenInput & {
  /** The one that the input is based on. */
  version: number;
  /** The gains that the person has confirmed, by gainKey. */
  confirmed?: string[];
};

export type ChangeAgentTokenResult =
  | { status: "changed"; summary: AgentTokenSummary }
  /** Nothing is changed yet. */
  | { status: "needs_confirmation"; gains: TokenGain[] }
  | InputRefusal
  | {
      status:
        | ManagementRefusal
        | "agent_not_found"
        | PlaceRefusal
        | "not_found"
        | "version_conflict"
        /** The token is over and would be valid again beside too many others. */
        | "limit_reached";
    };

/**
 * Replaces the name of a token that is not revoked and all that restricts it. What it reaches already stays, unless the input leaves it
 * out: a higher level, another right, the right to write again or a later end is judged anew for every place.
 */
export async function changeAgentToken(
  headers: Headers,
  workspaceId: string,
  agentId: string,
  tokenId: string,
  input: ChangeAgentTokenInput,
): Promise<ChangeAgentTokenResult> {
  const read = readAgentInput(input);
  if (!("ok" in read)) return read;
  if (!UUID.test(tokenId)) return { status: "not_found" };
  try {
    return await withAgent<ChangeAgentTokenResult>(
      headers,
      workspaceId,
      agentId,
      async (client, accountId, { actor }) => {
        const found = await client.query<
          TokenRights &
            Following & {
              version: number;
              isLive: boolean;
              placeIds: string[];
            }
        >(
          `SELECT version, app.token_is_live(revoked_at, expires_at) AS "isLive", read_only AS "readOnly",
                  ${LEVELS} AS levels, chat_level AS chat, ${RIGHTS} AS rights,
                  true AS "excludesPersonal",
                  workspace_ids AS "workspaceIds", project_ids AS "placeIds", ${AREAS} AS areas,
                  follows_agent AS "followsAgent", to_json(follows_areas) AS "followsAreas",
                  json_build_object('requests', request_limit, 'changes', change_limit,
                                    'concurrent', concurrency_limit) AS limits
             FROM api_token t WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL FOR UPDATE`,
          [tokenId, accountId],
        );
        const before = found.rows[0];
        if (!before) return { status: "not_found" };
        if (before.version !== input.version) {
          return { status: "version_conflict" };
        }
        let ends: Date | null | undefined;
        if (input.expiry !== undefined) {
          ends = await readExpiry(client, actor.accountId, input.expiry);
          if (ends === undefined) return { status: "invalid_expiry" };
          if (!before.isLive && !(await hasRoom(client, accountId))) {
            return { status: "limit_reached" };
          }
        }
        const places = await choosePlaces(client, accountId, input, {
          tokenId,
          placeIds: before.placeIds,
        });
        if ("status" in places) return places;
        const options = await selectScopeOptions(client, actor.accountId);
        const gains: TokenGain[] = [
          // Of what comes later. What there is already is told one by one.
          ...options
            .filter(({ id }) => id === workspaceId)
            .flatMap(({ id, name }) =>
              TOKEN_AREAS.filter(
                (area) => follows(places, area) && !follows(before, area),
              ).map((area) => ({
                ...{ kind: "area" as const, area, id, name, personal: false },
              })),
            ),
          ...gainsOf(options, before, {
            workspaceIds: [],
            placeIds: places.placeIds,
            areas: NO_AREAS,
            ...read.access,
            excludesPersonal: true,
            limits: read.limits,
          }),
        ];
        if (gains.some((gain) => !input.confirmed?.includes(gainKey(gain)))) {
          return { status: "needs_confirmation", gains };
        }
        const { rows } = await client.query<AgentTokenSummary>(
          `UPDATE api_token AS t
              SET label = $3, read_only = $4, project_ids = $5::uuid[], follows_agent = $6,
                  request_limit = $7, change_limit = $8, concurrency_limit = $9,
                  (${ACCESS_NAMES}) = ROW ($10, $11, $12, $13, $14, $15, $16, $17),
                  expires_at = CASE WHEN $18 THEN $19::timestamptz ELSE t.expires_at END,
                  follows_areas = $20::text[]
            WHERE t.id = $1 AND t.user_id = $2
           RETURNING ${COLUMNS}`,
          [
            tokenId,
            accountId,
            read.name,
            read.access.readOnly,
            places.placeIds,
            places.followsAgent,
            read.limits.requests,
            read.limits.changes,
            read.limits.concurrent,
            ...accessValues(read.access),
            ends !== undefined,
            ends?.toISOString() ?? null,
            places.followsAreas,
          ],
        );
        return { status: "changed", summary: rows[0]! };
      },
    );
  } catch (error) {
    if (isBeyondRights(error)) return { status: "beyond_rights" };
    throw error;
  }
}

export type RevokeAgentTokenResult = {
  status: "revoked" | "not_found" | "agent_not_found" | ManagementRefusal;
};

/** It stops working with the next request. */
export async function revokeAgentToken(
  headers: Headers,
  workspaceId: string,
  agentId: string,
  tokenId: string,
): Promise<RevokeAgentTokenResult> {
  if (!UUID.test(tokenId)) return { status: "not_found" };
  return withAgent<RevokeAgentTokenResult>(
    headers,
    workspaceId,
    agentId,
    async (client, accountId) => {
      const { rowCount } = await client.query(
        "UPDATE api_token SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
        [tokenId, accountId],
      );
      return { status: rowCount === 1 ? "revoked" : "not_found" };
    },
  );
}
