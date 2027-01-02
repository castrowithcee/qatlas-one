import { describe, expect, it } from "vitest";
import { NO_AREAS, resolveScope, type ScopeOption } from "./scope";

const place = (id: string) => ({ id, name: id, archived: false });
const project = (id: string, personal = false) => ({ ...place(id), personal });
const options: ScopeOption[] = [
  {
    id: "A",
    name: "A",
    projects: [project("a1"), project("a2", true)],
    teamspaces: [place("t1")],
    bases: [project("d1")],
    personal: [{ id: "m1", name: "m1" }],
  },
  {
    id: "B",
    name: "B",
    projects: [project("b1")],
    teamspaces: [],
    bases: [],
    personal: [],
  },
  {
    id: "C",
    name: "C",
    projects: [],
    teamspaces: [],
    bases: [],
    personal: [],
  },
];
const resolve = (
  workspaceIds: string[],
  projectIds: string[],
  teamspaceIds: string[] = [],
  baseIds: string[] = [],
  personalIds?: string[],
  allWorkspaces?: boolean,
) =>
  resolveScope(options, {
    workspaceIds,
    projectIds,
    teamspaceIds,
    baseIds,
    personalIds,
    allWorkspaces,
  });

describe("resolveScope", () => {
  const all = (workspaceIds: string[], projectIds: string[] = []) =>
    resolve(workspaceIds, projectIds, [], [], undefined, true);

  it("leaves a token unrestricted only when all workspaces are asked for", () => {
    expect(all([])).toEqual({
      ...{ workspaceIds: null, placeIds: null, areas: NO_AREAS },
    });
    expect(resolve([], [])).toBe("empty_scope");
    expect(all(["A"])).toBe("mixed_scope");
    expect(all([], ["a1"])).toBe("mixed_scope");
  });

  it("keeps whole workspaces and single projects, without duplicates", () => {
    expect(resolve(["C", "C"], ["a2", "a2"])).toEqual({
      workspaceIds: ["C"],
      placeIds: ["a2"],
      areas: NO_AREAS,
    });
  });

  it("narrows a workspace to its selected projects", () => {
    expect(resolve(["A", "B"], ["a1"])).toEqual({
      workspaceIds: ["B"],
      placeIds: ["a1"],
      areas: NO_AREAS,
    });
  });

  it("takes single teamspaces like single projects", () => {
    expect(resolve(["A", "B"], [], ["t1"])).toEqual({
      workspaceIds: ["B"],
      placeIds: ["t1"],
      areas: NO_AREAS,
    });
    expect(resolve([], ["b1"], ["t1"])).toEqual({
      workspaceIds: [],
      placeIds: ["t1", "b1"],
      areas: NO_AREAS,
    });
    // Named as the other kind it is not offered.
    expect(resolve([], ["t1"])).toBe("invalid_scope");
    expect(resolve([], [], ["a1"])).toBe("invalid_scope");
  });

  it("takes a single personal area the same way", () => {
    expect(resolve(["A", "B"], [], [], [], ["m1"])).toEqual({
      workspaceIds: ["B"],
      placeIds: ["m1"],
      areas: NO_AREAS,
    });
    expect(resolve([], [], [], [], ["a1"])).toBe("invalid_scope");
  });

  it("takes single bases the same way", () => {
    expect(resolve(["A", "B"], ["a1"], [], ["d1"])).toEqual({
      workspaceIds: ["B"],
      placeIds: ["a1", "d1"],
      areas: NO_AREAS,
    });
    expect(resolve([], [], ["d1"])).toBe("invalid_scope");
    expect(resolve([], [], [], ["t1"])).toBe("invalid_scope");
  });

  it("keeps what the token names already, of whatever kind it is", () => {
    const held = { workspaceIds: ["X"], placeIds: ["x1", "t1"] };
    const keep = (workspaceIds: string[], projectIds: string[]) =>
      resolveScope(
        options,
        {
          ...{ workspaceIds, projectIds, teamspaceIds: [], baseIds: [] },
          personalIds: [],
        },
        held,
      );
    expect(keep(["X"], ["x1"])).toEqual({
      workspaceIds: ["X"],
      placeIds: ["x1"],
      areas: NO_AREAS,
    });
    expect(keep(["B"], ["x1", "t1"])).toEqual({
      workspaceIds: ["B"],
      placeIds: ["x1", "t1"],
      areas: NO_AREAS,
    });
    // A place is no workspace, and nothing else comes along.
    expect(keep(["x1"], [])).toBe("invalid_scope");
    expect(keep([], ["x2"])).toBe("invalid_scope");
    expect(keep([], [])).toBe("empty_scope");
  });

  describe("with whole areas", () => {
    const nothing = {
      ...{ workspaceIds: [], projectIds: [], teamspaceIds: [], baseIds: [] },
    };
    type Selection = Partial<Parameters<typeof resolveScope>[1]>;
    const choose = (
      selection: Selection,
      held?: Parameters<typeof resolveScope>[2],
    ) => resolveScope(options, { ...nothing, ...selection }, held);

    it("keeps an area beside single places of the others", () => {
      expect(
        choose({ areas: { projects: ["A", "B"] }, teamspaceIds: ["t1"] }),
      ).toEqual({
        workspaceIds: [],
        placeIds: ["t1"],
        areas: { ...NO_AREAS, projects: ["A", "B"] },
      });
    });

    it("narrows a workspace to its areas and an area to its places", () => {
      expect(
        choose({ workspaceIds: ["A", "B"], areas: { bases: ["A"] } }),
      ).toEqual({
        ...{ workspaceIds: ["B"], placeIds: [] },
        areas: { ...NO_AREAS, bases: ["A"] },
      });
      expect(
        choose({ areas: { knowledge: ["A"] }, personalIds: ["m1"] }),
      ).toEqual({ workspaceIds: [], placeIds: ["m1"], areas: NO_AREAS });
    });

    it("makes all three the whole workspace", () => {
      const every = { projects: ["A"], knowledge: ["A"], bases: ["A"] };
      expect(choose({ areas: every })).toEqual({
        ...{ workspaceIds: ["A"], placeIds: [], areas: NO_AREAS },
      });
      expect(choose({ areas: every, projectIds: ["a1"] })).toEqual({
        ...{ workspaceIds: [], placeIds: ["a1"] },
        areas: { projects: [], knowledge: ["A"], bases: ["A"] },
      });
    });

    it("keeps one out of reach only when the token has it", () => {
      const areas = { ...NO_AREAS, bases: ["X"] };
      const held = { workspaceIds: [], placeIds: [], areas };
      expect(choose({ areas }, held)).toEqual({
        ...{ workspaceIds: [], placeIds: [], areas },
      });
      expect(choose({ areas })).toBe("invalid_scope");
      expect(choose({ areas: { projects: ["X"] } }, held)).toBe(
        "invalid_scope",
      );
      expect(choose({ workspaceIds: ["X"] }, held)).toBe("invalid_scope");
      expect(choose({}, held)).toBe("empty_scope");
      expect(choose({ allWorkspaces: true, areas }, held)).toBe("mixed_scope");
    });
  });

  it("refuses anything that is not offered instead of dropping it", () => {
    expect(resolve(["X"], [])).toBe("invalid_scope");
    expect(resolve([], ["x1"])).toBe("invalid_scope");
    expect(resolve(["A"], ["x1"])).toBe("invalid_scope");
    expect(resolve(["a1"], [])).toBe("invalid_scope");
  });
});
