import { createTranslator } from "next-intl";
import { expect, it } from "vitest";
import tokens from "@/i18n/messages/de/tokens.json";
import type { TokenScope } from "@/lib/tokens";
import { scopeText } from "./scope-text";

const t = createTranslator({
  locale: "de",
  messages: { tokens },
  namespace: "tokens",
});

it("names whole areas with their workspace, also one out of reach", () => {
  const scope: TokenScope = {
    workspaces: [],
    projects: [],
    teamspaces: [
      { id: "t", name: "Team", workspaceId: "a", workspaceName: "A" },
    ],
    bases: [],
    personal: [],
    areas: {
      projects: [{ id: "a", name: "A" }],
      knowledge: [],
      bases: [{ id: "x", name: null }],
    },
  };
  expect(
    scopeText(scope, (area, workspace) => t("scopeArea", { area, workspace })),
  ).toBe(
    "Alle Projekte im Workspace A, auch künftige, Alle Bases im Workspace nicht mehr erreichbar, auch künftige, Teamspace Team (Workspace A)",
  );
});
