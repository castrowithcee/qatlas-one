// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findHoverTarget, watchHoverCards, type Shown } from "./hover-cards";
import { hasHoverCard } from "./hover-claim";

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const TASK = `/workspaces/${ID}/projekte/${ID}/aufgaben/${ID}`;

let shown: Shown | null;
let stop: () => void;
const fetched = vi.fn();

const byId = (id: string) => document.getElementById(id)!;
const pointer = (type: string, on: Element, pointerType = "mouse") =>
  on.dispatchEvent(
    Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType }),
  );
const key = (on: Element, name: string) => {
  const event = new KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
  });
  on.dispatchEvent(event);
  return event;
};
const rest = (ms = 400) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  window.history.pushState(null, "", `/workspaces/${ID}`);
  document.body.innerHTML = `
    <div data-markdown><a id="task" href="${TASK}">Task</a></div>
    <span id="person" data-hover="person:${OTHER}"><b id="within">Anna</b></span>
    <ul><li data-task-row><span id="row" data-hover="person:${ID}">Row</span></li></ul>
    <a id="loose" href="${TASK}">Elsewhere</a>
    <p id="nothing">Text</p>`;
  shown = null;
  fetched.mockReset();
  fetched.mockResolvedValue(Response.json({ kind: "task", title: "Task" }));
  vi.stubGlobal("fetch", fetched);
  stop = watchHoverCards((next) => (shown = next));
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("cards", () => {
  it("knows references and leaves lists of tasks alone", () => {
    expect(findHoverTarget(byId("task"))?.target).toEqual({
      kind: "task",
      id: ID,
    });
    expect(findHoverTarget(byId("within"))?.anchor).toBe(byId("person"));
    expect(findHoverTarget(byId("row"))).toBeNull();
    expect(findHoverTarget(byId("loose"))).toBeNull();
    expect(hasHoverCard(byId("task"))).toBe(true);
    stop();
    expect(hasHoverCard(byId("task"))).toBe(false);
  });

  it("loads only after a rest, once for each object", async () => {
    pointer("pointerover", byId("task"));
    await rest(399);
    expect(fetched).not.toHaveBeenCalled();
    await rest(1);
    expect(shown?.data).toMatchObject({ kind: "task" });
    pointer("pointerover", byId("nothing"));
    await rest(250);
    expect(shown).toBeNull();
    pointer("pointerover", byId("task"));
    await rest();
    expect(shown).not.toBeNull();
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("asks nothing for a mouse that passes, and aborts what it asked", async () => {
    pointer("pointerover", byId("task"));
    await rest(100);
    pointer("pointerover", byId("nothing"));
    await rest();
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockReturnValue(new Promise(() => {}));
    pointer("pointerover", byId("task"));
    await rest();
    pointer("pointerover", byId("nothing"));
    expect(fetched.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it("waits anew after a scroll below a resting mouse", async () => {
    pointer("pointerover", byId("task"));
    await rest(300);
    document.dispatchEvent(new Event("scroll"));
    await rest(300);
    expect(fetched).not.toHaveBeenCalled();
    await rest(100);
    expect(shown?.data).toMatchObject({ kind: "task" });
  });

  it("finds a mouse that rested before it listened", async () => {
    stop();
    const find = document.querySelectorAll.bind(document);
    vi.spyOn(document, "querySelectorAll").mockImplementation(((
      selector: string,
    ) =>
      selector === ":hover"
        ? [document.body, byId("task")]
        : find(selector)) as typeof document.querySelectorAll);
    stop = watchHoverCards((next) => (shown = next));
    await rest();
    expect(shown?.anchor).toBe(byId("task"));
    vi.restoreAllMocks();
  });

  it("goes with its link, unless the mouse is in it", async () => {
    const isIn = vi.spyOn(document, "querySelector");
    isIn.mockReturnValue(document.body);
    pointer("pointerover", byId("task"));
    await rest();
    byId("task").remove();
    await rest(0);
    expect(shown).not.toBeNull();
    isIn.mockReturnValue(null);
    byId("loose").remove();
    await rest(0);
    expect(shown).toBeNull();
    isIn.mockRestore();
  });

  it("shows nothing for what is not found", async () => {
    fetched.mockResolvedValue(new Response(null, { status: 404 }));
    pointer("pointerover", byId("person"));
    await rest();
    expect(fetched.mock.calls[0]![0]).toBe(
      `/hover-card?id=${OTHER}&workspace=${ID}`,
    );
    expect(shown).toBeNull();
  });

  it("closes only itself with Escape and stays closed under the mouse", async () => {
    const below = vi.fn();
    document.body.addEventListener("keydown", below);
    pointer("pointerover", byId("task"));
    await rest();
    const event = key(document.body, "Escape");
    expect(shown).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(below).not.toHaveBeenCalled();
    pointer("pointerover", byId("task"));
    await rest();
    expect(shown).toBeNull();
    document.body.removeEventListener("keydown", below);
  });

  it("opens with the focus of the keyboard and goes with it", async () => {
    const link = byId("task");
    vi.spyOn(link, "matches").mockReturnValue(true);
    link.focus();
    await rest();
    expect(shown?.byFocus).toBe(true);
    link.blur();
    expect(shown).toBeNull();
  });

  it("does not open by touch", async () => {
    const link = byId("task");
    vi.spyOn(link, "matches").mockReturnValue(true);
    pointer("pointerover", link, "touch");
    pointer("pointerdown", link, "touch");
    link.focus();
    await rest();
    expect(fetched).not.toHaveBeenCalled();
  });
});
