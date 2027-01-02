import type { AgentTokenSummary } from "@/lib/agents/workspace-tokens";
import type { TokenArea } from "@/lib/tokens/levels";

const OUT_OF_REACH = "Nicht mehr erreichbar";

/** The places that a token of an agent names, for its form, and how its scope reads in the list. */
export function scopeOf(
  token: Pick<AgentTokenSummary, "scope" | "followsAgent" | "followsAreas">,
  allOf: (area: TokenArea) => string,
) {
  const named = [
    ["projects", token.scope?.projects ?? []],
    ["knowledge", token.scope?.teamspaces ?? []],
    ["bases", token.scope?.bases ?? []],
  ] as const;
  const places = named
    .flatMap(([, ofArea]) => ofArea)
    .map(({ id, name }) => ({ id, name: name ?? OUT_OF_REACH }));
  // The places of a followed area are told by the area, but not those that are out of reach.
  const told = [
    ...token.followsAreas.map(allOf),
    ...named.flatMap(([area, ofArea]) =>
      ofArea
        .filter(
          ({ name }) => name === null || !token.followsAreas.includes(area),
        )
        .map(({ name }) => name ?? OUT_OF_REACH),
    ),
  ];
  const text = token.followsAgent
    ? "Alle Orte, auch künftige"
    : told.join(", ") || "Noch kein Ort";
  return { places, text };
}
