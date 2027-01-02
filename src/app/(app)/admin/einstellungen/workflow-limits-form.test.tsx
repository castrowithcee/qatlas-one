// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { createTranslator } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  changeInstanceSetting,
  readInstanceSetting,
} from "@/lib/instance-settings";
import {
  DEFAULT_WORKFLOW_LIMITS,
  WORKFLOW_LIMIT_NAMES,
  workflowLimitsSchema,
} from "@/lib/workflows/limits";
import { changeWorkflowLimitsAction } from "./actions";
import { workflowLimitTexts } from "./workflow-limits";
import { WorkflowLimitsForm } from "./workflow-limits-form";

vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next-intl/server", async () => {
  const { loadMessages } = await import("@/i18n/messages");
  const messages = await loadMessages("en", ["workflows"]);
  return {
    getTranslations: async (namespace: "workflows.limits") =>
      createTranslator({ locale: "en", messages, namespace } as never),
  };
});
vi.mock("@/lib/auth/page", () => ({
  requireInstanceAdmin: async () => ({ user: { id: "admin" } }),
}));
vi.mock("@/lib/instance-settings", () => ({
  changeInstanceSetting: vi.fn(),
  readInstanceSetting: vi.fn(),
}));

const values = workflowLimitTexts((name) => DEFAULT_WORKFLOW_LIMITS[name]);
const texts = {
  ...workflowLimitTexts((name) => `Label of ${name}`),
  ...{ hint: "Hint", save: "Save" },
};
const formData = (entered: Record<string, string>) => {
  const form = new FormData();
  const all = { ...values, version: "1", ...entered };
  for (const [name, value] of Object.entries(all)) form.set(name, value);
  return form;
};

beforeEach(() => {
  vi.mocked(changeInstanceSetting).mockImplementation(
    async (_actor, _key, value) => {
      const parsed = workflowLimitsSchema.safeParse(value);
      return parsed.success
        ? { status: "changed" as const }
        : { status: "invalid" as const, issues: parsed.error.issues };
    },
  );
});
afterEach(cleanup);

it("saves every limit", async () => {
  expect([...WORKFLOW_LIMIT_NAMES].sort()).toEqual(
    Object.keys(DEFAULT_WORKFLOW_LIMITS).sort(),
  );
  expect(
    await changeWorkflowLimitsAction(null, formData({ passes: "50" })),
  ).toEqual({ tone: "info", message: "Saved." });
  expect(changeInstanceSetting).toHaveBeenCalledWith(
    expect.anything(),
    "workflows.limits",
    { ...DEFAULT_WORKFLOW_LIMITS, passes: 50 },
    "1",
  );
});

it("names the field that is wrong and keeps what was entered", async () => {
  render(<WorkflowLimitsForm values={values} version="1" texts={texts} />);
  const field = () =>
    screen.getByRole<HTMLInputElement>("spinbutton", { name: "Label of runs" });
  expect(field().value).toBe("100");
  fireEvent.input(field(), { target: { value: "5000" } });
  await act(async () =>
    fireEvent.submit(field().form!, { bubbles: true, cancelable: true }),
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Runs at the same time per place: 1 to 1,000.",
  );
  expect(field().value).toBe("5000");
  expect(field().getAttribute("aria-invalid")).toBe("true");
});

it("tells after a conflict what is stored", async () => {
  vi.mocked(changeInstanceSetting).mockResolvedValue({ status: "conflict" });
  vi.mocked(readInstanceSetting).mockResolvedValue({
    value: { ...DEFAULT_WORKFLOW_LIMITS, steps: 7 },
    version: "2",
  });
  const state = await changeWorkflowLimitsAction(
    null,
    formData({ steps: "9" }),
  );
  expect(state?.message).toContain("Steps per run 7");
  expect(state?.entered).toEqual({
    values: { ...values, steps: "9" },
    version: "2",
  });
});
