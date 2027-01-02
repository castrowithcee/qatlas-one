import { TOKEN_AREAS, type TokenArea } from "./levels";

/** What a person can restrict a token to: the own workspaces, each with the own places. */
export type ScopeOption = {
  id: string;
  name: string;
  projects: {
    id: string;
    name: string;
    archived: boolean;
    /** Whether it lies in a personal area. */
    personal: boolean;
  }[];
  teamspaces: { id: string; name: string; archived: boolean }[];
  /** personal: as for the projects. */
  bases: { id: string; name: string; archived: boolean; personal: boolean }[];
  /**
   * The own personal area, if there is one yet, and those the account is invited to. Each stands for
   * its pages and files alone, its projects and bases are chosen one by one.
   */
  personal: { id: string; name: string }[];
};

/** By area the workspaces of which a token reaches all places of that area, also later ones. */
export type WholeAreas = Record<TokenArea, string[]>;
export const NO_AREAS: WholeAreas = { projects: [], knowledge: [], bases: [] };

/** What a token can name one by one, by area. */
export const placesByArea = (
  option: ScopeOption,
): Record<TokenArea, { id: string }[]> => ({
  projects: option.projects,
  knowledge: [...option.teamspaces, ...option.personal],
  bases: option.bases,
});

/**
 * As stored at the token: workspaces reachable as a whole, whole areas of others and single places, of whatever kind.
 * Without workspaceIds and placeIds it is not restricted. app.acting_token_covers and its neighbours read it the same way.
 */
export type StoredScope = { areas: WholeAreas } & (
  | { workspaceIds: null; placeIds: null }
  | { workspaceIds: string[]; placeIds: string[] }
);

export type ScopeRefusal =
  /** Names something that is not offered. */
  | "invalid_scope"
  /** Names nothing: a token without a restriction has to be asked for. */
  | "empty_scope"
  /** Asks for all workspaces and for single ones or places at once. */
  | "mixed_scope";

/**
 * Turns a selection into the stored form.
 * A selected place narrows its area and its workspace to the selected places, and a selected area narrows its workspace,
 * so neither is kept as a whole along with them. All three areas are the whole workspace.
 * What a token names already (held) may stay although it is not offered: the account no longer reaches it, and its kind
 * may be unknown.
 */
export function resolveScope(
  options: ScopeOption[],
  selection: {
    allWorkspaces?: boolean;
    workspaceIds: string[];
    projectIds: string[];
    teamspaceIds: string[];
    baseIds: string[];
    personalIds?: string[];
    areas?: Partial<WholeAreas>;
  },
  held: { workspaceIds: string[]; placeIds: string[]; areas?: WholeAreas } = {
    workspaceIds: [],
    placeIds: [],
  },
): StoredScope | ScopeRefusal {
  const workspaces = new Set(selection.workspaceIds);
  const projects = new Set(selection.projectIds);
  const teamspaces = new Set(selection.teamspaceIds);
  const bases = new Set(selection.baseIds);
  const personal = new Set(selection.personalIds);
  const areas = {
    projects: new Set(selection.areas?.projects),
    knowledge: new Set(selection.areas?.knowledge),
    bases: new Set(selection.areas?.bases),
  };
  const unresolved = () =>
    TOKEN_AREAS.reduce((sum, area) => sum + areas[area].size, 0) +
    workspaces.size +
    projects.size +
    teamspaces.size +
    bases.size +
    personal.size;
  if (selection.allWorkspaces) {
    if (unresolved() > 0) return "mixed_scope";
    return { workspaceIds: null, placeIds: null, areas: NO_AREAS };
  }
  if (unresolved() === 0) return "empty_scope";
  const workspaceIds: string[] = [];
  const placeIds: string[] = [];
  const whole: WholeAreas = { projects: [], knowledge: [], bases: [] };
  for (const option of options) {
    const chosen: Record<TokenArea, { id: string }[]> = {
      projects: option.projects.filter((p) => projects.delete(p.id)),
      knowledge: [
        ...option.teamspaces.filter((t) => teamspaces.delete(t.id)),
        ...option.personal.filter((p) => personal.delete(p.id)),
      ],
      bases: option.bases.filter((b) => bases.delete(b.id)),
    };
    const places = TOKEN_AREAS.flatMap((area) => chosen[area]);
    placeIds.push(...places.map(({ id }) => id));
    const named = TOKEN_AREAS.filter((area) => areas[area].delete(option.id));
    const all = named.filter((area) => chosen[area].length === 0);
    const isWhole =
      workspaces.delete(option.id) && named.length + places.length === 0;
    if (isWhole || all.length === TOKEN_AREAS.length) {
      workspaceIds.push(option.id);
    } else {
      for (const area of all) whole[area].push(option.id);
    }
  }
  for (const id of held.workspaceIds) {
    if (workspaces.delete(id)) workspaceIds.push(id);
  }
  for (const area of TOKEN_AREAS) {
    for (const id of held.areas?.[area] ?? []) {
      if (areas[area].delete(id)) whole[area].push(id);
    }
  }
  for (const id of held.placeIds) {
    let isLeft = false;
    for (const places of [projects, teamspaces, bases, personal]) {
      isLeft = places.delete(id) || isLeft;
    }
    if (isLeft && !placeIds.includes(id)) placeIds.push(id);
  }
  if (unresolved() > 0) return "invalid_scope";
  return { workspaceIds, placeIds, areas: whole };
}
