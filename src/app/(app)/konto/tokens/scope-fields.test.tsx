// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithTexts } from "@/i18n/test-texts";
import frame from "@/i18n/messages/de/frame.json";
import type { ScopeOption, TokenScope } from "@/lib/tokens";
import { changeApiToken } from "@/lib/tokens";
import { EditTokenForm, type TokenSettings } from "./token-forms";
import { EMPTY, TokenFields } from "./token-fields";

vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/tokens", () => ({
  changeApiToken: vi.fn(),
  createApiToken: vi.fn(),
  revokeApiToken: vi.fn(),
}));
vi.mock("@/lib/assistants", () => ({ changeConnection: vi.fn() }));

// happy-dom knows no popovers.
HTMLElement.prototype.showPopover = () => {};
HTMLElement.prototype.hidePopover = () => {};
// Without a size a long list draws all of its entries at once in a test, which React may take for an endless update.
vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
afterEach(cleanup);

const project = (id: string, name: string, archived = false) => ({
  ...{ id, name, archived },
  personal: false,
});
const workspaces: ScopeOption[] = [
  {
    ...{ id: "a", name: "A", teamspaces: [], bases: [] },
    projects: [
      project("p1", "Zaun"),
      project("p2", "Alt", true),
      { ...project("own", "Garten"), personal: true },
      ...Array.from({ length: 200 }, (_, at) =>
        project(`n${at}`, `Nummer ${at}`),
      ),
    ],
    personal: [{ id: "me", name: "Persönlich von Miriam" }],
  },
  {
    ...{ id: "b", name: "B", bases: [], projects: [], personal: [] },
    teamspaces: [{ id: "t", name: "Team", archived: false }],
  },
];

const scope: TokenScope = {
  workspaces: [
    { id: "b", name: "B" },
    { id: "gone", name: "Früher" },
  ],
  projects: [
    { id: "p1", name: "Zaun", workspaceId: "a", workspaceName: "A" },
    { id: "p2", name: "Alt", workspaceId: "a", workspaceName: "A" },
    { id: "x", name: null, workspaceId: null, workspaceName: null },
  ],
  teamspaces: [],
  bases: [],
  personal: [],
};

const settings: TokenSettings = {
  ...{ id: "a", name: "Nachtlauf", version: 4 },
  ...{ readOnly: false, excludesPersonal: false, scope },
  levels: { projects: "none", knowledge: "edit", bases: "edit" },
  chat: "none",
  rights: { delete: true, export: false, import: false, automate: false },
  limits: { requests: null, changes: null, concurrent: null },
  end: null,
};

const click = (element: HTMLElement) =>
  act(async () => void fireEvent.click(element));
const button = (name: string | RegExp) =>
  screen.getByRole("button", { name, hidden: true });
const submit = () =>
  act(async () => {
    fireEvent.submit(document.querySelector("form")!);
  });
const sent = () => vi.mocked(changeApiToken).mock.lastCall![2];
const render = (token: TokenSettings = settings) =>
  renderWithTexts(
    <EditTokenForm
      {...{ token, workspaces }}
      most={{ requests: 600, changes: 6000, concurrent: 10 }}
      today="2026-01-01"
      onDone={() => {}}
      onSaved={() => {}}
    />,
  );
/** Opens the list of an area and returns its search. */
async function openPicker(what: string) {
  await click(button(`${what} wählen`));
  // Until the list is loaded another field stands in for its search.
  await waitFor(
    () =>
      expect(
        screen
          .getByRole("listbox", { name: new RegExp(what), hidden: true })
          .querySelector("[role=option][data-key]"),
      ).toBeTruthy(),
    { timeout: 15_000 },
  );
  return screen.getByRole("searchbox", { hidden: true });
}
const single = (workspace: string, name = "Einzelne Orte") =>
  click(
    within(
      screen.getByRole("group", { name: `Umfang im Workspace ${workspace}` }),
    ).getByRole("button", { name }),
  );

it("saves an unchanged token with exactly its scope, also what is hidden or out of reach", async () => {
  vi.mocked(changeApiToken).mockResolvedValue({ status: "invalid_name" });
  render();
  await submit();
  // The places of projects stay although projects are set to no access.
  expect(sent()).toMatchObject({
    allWorkspaces: false,
    workspaceIds: ["b", "gone"],
    projectIds: ["x", "p1", "p2"],
    teamspaceIds: [],
    baseIds: [],
    personalIds: [],
  });
  // Only what is chosen stands on the page, however many there are.
  expect(screen.queryAllByRole("checkbox", { name: /Nummer/ })).toHaveLength(0);
  expect(document.body.textContent).not.toContain("Nummer 7");
  expect(document.body.textContent).toContain("Alt (archiviert)");
});

it("never turns a workspace with single places into a whole one", async () => {
  vi.mocked(changeApiToken).mockResolvedValue({ status: "empty_scope" });
  render();
  await click(button("Zaun entfernen"));
  await click(button("Alt entfernen"));
  await submit();
  expect(sent()).toMatchObject({
    workspaceIds: ["b", "gone"],
    projectIds: ["x"],
  });
  expect(document.body.textContent).toContain(
    "So gehört der Workspace nicht zum Umfang.",
  );
  // The refusal keeps what is chosen.
  expect(
    screen.queryByRole("button", { name: "Zaun entfernen", hidden: true }),
  ).toBeNull();
  await single("A", "Alles darin");
  await submit();
  expect(sent().workspaceIds).toEqual(["a", "b", "gone"]);
});

it("picks places by keyboard search and keeps them after a refusal", async () => {
  vi.mocked(changeApiToken).mockResolvedValue({ status: "invalid_name" });
  render();
  const search = await openPicker("Projekte");
  fireEvent.change(search, { target: { value: "Nummer 199" } });
  await waitFor(() =>
    expect(
      screen
        .getByRole("option", { name: "Nummer 199", hidden: true })
        .hasAttribute("data-focused"),
    ).toBe(true),
  );
  await act(async () => void fireEvent.keyDown(search, { key: "Enter" }));
  await submit();
  expect(sent().projectIds).toEqual(["x", "p1", "p2", "n199"]);
  expect(button("Nummer 199 entfernen")).toBeTruthy();
});

it("keeps personal places from being chosen while they are left out", async () => {
  render();
  await click(screen.getByRole("checkbox", { name: /^Ohne persönliche/ }));
  const search = await openPicker("Projekte");
  fireEvent.change(search, { target: { value: "Garten" } });
  const garden = await screen.findByRole("option", {
    ...{ name: /^Garten/, hidden: true },
  });
  expect(garden.getAttribute("aria-disabled")).toBe("true");
});

it("offers every place as a checkbox without a script", () => {
  const markup = renderToString(
    <NextIntlClientProvider locale="de" messages={{ frame }}>
      <TokenFields
        shown={{ ...EMPTY, scope: ["some"], project: ["p1"] }}
        workspaces={workspaces}
        most={{ requests: 600, changes: 6000, concurrent: 10 }}
        refusal={null}
      />
    </NextIntlClientProvider>,
  );
  const page = document.createElement("div");
  page.innerHTML = markup;
  const boxes = (name: string) => [
    ...page.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`),
  ];
  expect(boxes("project")).toHaveLength(203);
  expect(boxes("project").filter((box) => box.defaultChecked)).toHaveLength(1);
  // A place narrows its workspace, which is not ticked for it.
  expect(boxes("workspace").map((box) => box.defaultChecked)).toEqual([
    false,
    false,
  ]);
  expect(boxes("teamspace")).toHaveLength(1);
});
