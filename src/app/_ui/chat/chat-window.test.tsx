// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { WithFrameTexts } from "@/i18n/test-texts";
import { finderOf, WithPeople } from "../people-test";
import { ChatWindowSlot } from "./chat-window-slot";
import { READ_MS } from "./reads";
import { CHANNEL, FakeSource, fakeChat, ME } from "./test-chat";
import {
  ChatWindowPlace,
  forgetChatWindows,
  isChatPage,
  openChatWindow,
  setChatWindow,
} from "./window-state";
import { createChat } from "./workspace-chat";

const location = vi.hoisted(() => ({ pathname: "/workspaces/w/projekte/p" }));
vi.mock("next/navigation", () => ({
  usePathname: () => location.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
const current = vi.hoisted(() => ({ chat: null as unknown }));
vi.mock("./workspace-chat", async (original) => ({
  ...(await original<typeof import("./workspace-chat")>()),
  chatOf: () => current.chat,
}));

let isPhone = false;
let visibility = "visible";
let ends: (() => void)[] = [];

beforeAll(() => {
  HTMLElement.prototype.hidePopover ??= () => {};
  HTMLElement.prototype.showPopover ??= () => {};
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeSource);
  FakeSource.all = [];
  isPhone = false;
  visibility = "visible";
  location.pathname = "/workspaces/w/projekte/p";
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility as DocumentVisibilityState,
  );
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query.includes("width <") && isPhone,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return { height: "row" in this.dataset ? 50 : 0 } as DOMRect;
    },
  );
});
afterEach(() => {
  cleanup();
  for (const end of ends) end();
  ends = [];
  sessionStorage.clear();
  localStorage.clear();
  forgetChatWindows();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const wait = (ms = 0) =>
  act(async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(ms);
  });

async function start(server = fakeChat()) {
  const chat = createChat("w", ME, server.api);
  current.chat = chat;
  ends.push(chat.start());
  FakeSource.all.at(-1)!.send("cursor", {}, "1");
  await wait();
  return server;
}

async function show(workspaceId: string | null = "w") {
  const ui = () => (
    <WithFrameTexts>
      <WithPeople find={vi.fn(finderOf([]))}>
        <ChatWindowPlace value={workspaceId}>
          <button data-chat-window-button>Öffnen</button>
          <ChatWindowSlot
            account={{ id: ME, name: "Mira" }}
            maxFileBytes={100}
          />
        </ChatWindowPlace>
      </WithPeople>
    </WithFrameTexts>
  );
  const view = render(ui());
  await wait();
  await wait();
  return { ...view, again: () => view.rerender(ui()) };
}

const chatWindow = () => screen.queryByRole("region", { name: "Chat" });
const open = () => act(() => openChatWindow(ME, "w"));

describe("ChatWindowSlot", () => {
  it("knows the pages of the chat", () => {
    expect(isChatPage("/workspaces/w/chat")).toBe(true);
    expect(isChatPage("/workspaces/w/chat/c")).toBe(true);
    expect(isChatPage("/workspaces/w/projekte/p/chat")).toBe(true);
    expect(isChatPage("/workspaces/w/wissen/t/chat")).toBe(true);
    expect(isChatPage("/workspaces/w/projekte/p")).toBe(false);
    expect(isChatPage("/workspaces/w/projekte/chat")).toBe(false);
  });

  it("stays open after a reload, and another tab does not change that", async () => {
    await start();
    const first = await show();
    expect(chatWindow()).toBeNull();
    open();
    await wait();
    await wait();
    expect(screen.getByRole("textbox")).toBe(document.activeElement);
    first.unmount();
    // As the other tab leaves it on the device.
    localStorage.setItem(`chat-window:${ME}:w`, '{"isOpen":false}');
    forgetChatWindows();
    await show();
    expect(chatWindow()).not.toBeNull();
    expect(screen.getByRole("textbox")).not.toBe(document.activeElement);
  });

  it.each([
    ["on a page of the chat", "/workspaces/w/chat/c", "w", false],
    ["in the instance", "/admin", null, false],
    ["on a phone", "/workspaces/w/projekte/p", "w", true],
  ])("is not there %s", async (_, pathname, workspaceId, phone) => {
    await start();
    location.pathname = pathname;
    isPhone = phone;
    setChatWindow(ME, "w", { isOpen: true });
    await show(workspaceId);
    expect(chatWindow()).toBeNull();
  });

  it("reads only while it is visible", async () => {
    const server = fakeChat();
    server.write("anna", "Hallo");
    await start(server);
    visibility = "hidden";
    await show();
    open();
    await wait(READ_MS * 2);
    await wait(READ_MS * 2);
    expect(server.api.read).not.toHaveBeenCalled();
    visibility = "visible";
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await wait(READ_MS * 2);
    expect(server.api.read).toHaveBeenCalledWith(CHANNEL, 1);
  });

  it("does not read under a dialog, until that is closed", async () => {
    const server = fakeChat();
    server.write("anna", "Hallo");
    await start(server);
    await show();
    const dialog = document.body.appendChild(document.createElement("dialog"));
    // happy-dom knows no :modal.
    const find = document.querySelectorAll.bind(document);
    vi.spyOn(document, "querySelectorAll").mockImplementation(
      (selector: string) =>
        find(selector === "dialog:modal" ? "dialog[open]" : selector),
    );
    dialog.showModal();
    open();
    await wait(READ_MS * 2);
    await wait(READ_MS * 2);
    expect(server.api.read).not.toHaveBeenCalled();
    act(() => dialog.close());
    await wait(READ_MS * 2);
    expect(server.api.read).toHaveBeenCalledWith(CHANNEL, 1);
    dialog.remove();
  });

  it("shows the choice once its channel is left", async () => {
    const server = await start();
    await show();
    open();
    await wait();
    await wait();
    expect(screen.getByRole("textbox")).toBeTruthy();
    server.become({ joined: false });
    act(() =>
      FakeSource.all.at(-1)!.send("change", {
        ...{ type: "chat_channel", id: CHANNEL, kind: "upsert" },
        projectId: null,
      }),
    );
    await wait(1_000);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(chatWindow()).not.toBeNull();
  });

  it("closes with Escape only from within, and gives the focus back", async () => {
    await start();
    await show();
    open();
    await wait();
    await wait();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(chatWindow()).not.toBeNull();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(chatWindow()).toBeNull();
    expect(screen.getByRole("button", { name: "Öffnen" })).toBe(
      document.activeElement,
    );
  });
});
