import { expect, it } from "vitest";
import { scopeOf } from "./scope-text";

const place = (id: string, name: string | null) => ({
  ...{ id, name, workspaceId: "w", workspaceName: "Werk" },
});
const scope = {
  workspaces: [],
  projects: [place("p", "Katalog"), place("x", null)],
  teamspaces: [],
  bases: [place("b", "Lager")],
  personal: [],
  areas: { projects: [], knowledge: [], bases: [] },
};
const allOf = (area: string) => `all ${area}`;

it("tells a followed area instead of its places, but what is out of reach", () => {
  const token = { scope, followsAgent: false };
  expect(
    scopeOf({ ...token, followsAreas: ["projects", "knowledge"] }, allOf).text,
  ).toBe("all projects, all knowledge, Nicht mehr erreichbar, Lager");
  expect(scopeOf({ ...token, followsAreas: [] }, allOf).text).toBe(
    "Katalog, Nicht mehr erreichbar, Lager",
  );
});
