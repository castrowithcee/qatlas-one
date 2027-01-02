// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithTexts } from "@/i18n/test-texts";
import { changeTokenAction } from "./actions";
import { EditAgentTokenForm } from "./token-forms";

vi.mock("./actions", () => ({ changeTokenAction: vi.fn() }));
// happy-dom knows no popovers.
HTMLElement.prototype.showPopover = () => {};
HTMLElement.prototype.hidePopover = () => {};
afterEach(cleanup);

it("saves the places of a token as they are and drops only what is removed", async () => {
  vi.mocked(changeTokenAction).mockResolvedValue({
    message: "Nein",
    entered: { scope: ["some"], place: ["p", "old"] },
  });
  renderWithTexts(
    <EditAgentTokenForm
      workspaceId="w"
      agentId="a"
      places={[
        { id: "p", name: "Katalog", kind: "project" },
        { id: "b", name: "Lager", kind: "base" },
      ]}
      most={{ requests: 10, changes: 10, concurrent: 10 }}
      today="2027-02-03"
      onDone={() => {}}
      onSaved={() => {}}
      token={{
        ...{ id: "t", name: "Server", version: 1, readOnly: false },
        levels: { projects: "edit", knowledge: "edit", bases: "none" },
        chat: "none",
        rights: { delete: true, export: false, import: false, automate: false },
        followsAgent: false,
        followsAreas: [],
        limits: { requests: null, changes: null, concurrent: null },
        places: [
          { id: "p", name: "Katalog" },
          { id: "old", name: "Nicht mehr erreichbar" },
        ],
        end: null,
      }}
    />,
  );
  const sent = () =>
    vi.mocked(changeTokenAction).mock.lastCall![0].getAll("place");
  const submit = () =>
    act(async () => {
      fireEvent.submit(document.querySelector("form")!);
    });
  await submit();
  expect(sent()).toEqual(["old", "p"]);
  await act(
    async () =>
      void fireEvent.click(
        screen.getByRole("button", { name: "Katalog entfernen" }),
      ),
  );
  await submit();
  expect(sent()).toEqual(["old"]);
});

it("saves a followed area unchanged, brings single places back and drops the area on request", async () => {
  vi.mocked(changeTokenAction).mockResolvedValue({
    message: "Nein",
    entered: { scope: ["some"], areas: ["projects"], place: ["old", "b"] },
  });
  renderWithTexts(
    <EditAgentTokenForm
      workspaceId="w"
      agentId="a"
      places={[
        { id: "p", name: "Katalog", kind: "project" },
        { id: "b", name: "Lager", kind: "base" },
      ]}
      most={{ requests: 10, changes: 10, concurrent: 10 }}
      today="2027-02-03"
      onDone={() => {}}
      onSaved={() => {}}
      token={{
        ...{ id: "t", name: "Server", version: 1, readOnly: false },
        levels: { projects: "none", knowledge: "edit", bases: "edit" },
        chat: "none",
        rights: { delete: true, export: false, import: false, automate: false },
        followsAgent: false,
        followsAreas: ["projects"],
        limits: { requests: null, changes: null, concurrent: null },
        places: [
          { id: "p", name: "Katalog" },
          { id: "old", name: "Nicht mehr erreichbar" },
          { id: "b", name: "Lager" },
        ],
        end: null,
      }}
    />,
  );
  const sent = (name: string) =>
    vi.mocked(changeTokenAction).mock.lastCall![0].getAll(name);
  const submit = () =>
    act(async () => {
      fireEvent.submit(document.querySelector("form")!);
    });
  const click = (name: string) =>
    act(
      async () =>
        void fireEvent.click(
          screen.getByRole("button", { name, hidden: true }),
        ),
    );
  await submit();
  expect(sent("areas")).toEqual(["projects"]);
  expect(sent("place")).toEqual(["old", "b"]);
  // After the refusal. Nothing was chosen one by one before, so nothing comes back.
  await click("Alle, auch künftige entfernen");
  await submit();
  expect(sent("areas")).toEqual([]);
  expect(sent("place")).toEqual(["old", "b"]);

  await click("Bases wählen");
  const all = await screen.findByRole(
    "option",
    { name: "Alle, auch künftige", hidden: true },
    { timeout: 15_000 },
  );
  await act(async () => void fireEvent.click(all));
  await submit();
  expect(sent("areas")).toEqual(["bases"]);
  expect(sent("place")).toEqual(["old"]);
  await click("Alle, auch künftige entfernen");
  await submit();
  expect(sent("place")).toEqual(["old", "b"]);
});
