// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithTexts } from "@/i18n/test-texts";
import { changeTokenAction } from "./actions";
import { EditAgentTokenForm } from "./token-forms";

vi.mock("./actions", () => ({ changeTokenAction: vi.fn() }));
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
