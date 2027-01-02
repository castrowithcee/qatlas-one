import type { TokenScope } from "@/lib/tokens";
import { TOKEN_AREAS, type TokenArea } from "@/lib/tokens/levels";
import { GONE } from "./words";

/** Null for a token without a restriction. */
export function scopeText(
  scope: TokenScope | null,
  allOf: (area: TokenArea, workspace: string) => string,
): string | null {
  if (!scope) return null;
  return [
    ...scope.workspaces.map((w) => `Workspace ${w.name ?? GONE}`),
    ...TOKEN_AREAS.flatMap((area) =>
      scope.areas[area].map((w) => allOf(area, w.name ?? GONE)),
    ),
    ...scope.projects.map((p) =>
      p.name === null
        ? `Projekt ${GONE}`
        : `Projekt ${p.name} (Workspace ${p.workspaceName ?? GONE})`,
    ),
    ...scope.teamspaces.map((t) =>
      t.name === null
        ? `Teamspace ${GONE}`
        : `Teamspace ${t.name} (Workspace ${t.workspaceName ?? GONE})`,
    ),
    ...scope.bases.map(
      (b) => `Base ${b.name ?? GONE} (Workspace ${b.workspaceName ?? GONE})`,
    ),
    ...scope.personal.map((p) =>
      p.name === null
        ? `Persönlicher Bereich ${GONE}`
        : `${p.name} (Workspace ${p.workspaceName ?? GONE})`,
    ),
  ].join(", ");
}
