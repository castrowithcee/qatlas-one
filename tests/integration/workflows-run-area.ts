import type * as Areas from "@/lib/workflows/areas";
import { createDirectory, type WorkflowArea } from "@/lib/workflows/directory";
import type * as Handlers from "@/lib/workflows/handlers";
import { Refused, type AreaHandlers } from "@/lib/workflows/handler";

/** Steps for tests alone: nothing in the app yields a list yet, and nothing there fails when it is told to. */
const TEST_AREA: WorkflowArea = {
  area: "test",
  steps: [
    {
      type: "test.list",
      kind: "action",
      places: ["project", "base"],
      settings: [{ name: "size", kind: "choice", choices: ["0", "2", "3"] }],
      outlets: [{ name: "next" }],
      data: [{ name: "tasks", type: "task", list: true }],
    },
    {
      type: "test.refuse",
      kind: "action",
      places: ["project", "base"],
      settings: [{ name: "two", kind: "text", maxLength: 100 }],
      outlets: [{ name: "next" }],
      data: [],
    },
  ],
};

const TEST_HANDLERS: AreaHandlers = {
  steps: {
    "test.list": {
      async run({ client, place }, { size }) {
        const { rows } = await client.query<{ id: string }>(
          `SELECT t.id FROM task t JOIN task_project tp ON tp.task_id = t.id
            WHERE tp.project_id = $1 ORDER BY t.title LIMIT $2`,
          [place.placeId, Number(size)],
        );
        return {
          data: {
            tasks: rows.map(({ id }) => ({ type: "task", id })),
          },
        };
      },
    },
    /** Does nothing, and fails for a 2. */
    "test.refuse": {
      async run({ text }, { two }) {
        if ((await text(two)) === "2" && !disturb.accepts)
          throw new Refused("value_unavailable");
        return {};
      },
    },
  },
};

export const disturb: {
  /** Ends a step after its work, as if the worker or its connection had gone. */
  after?: ((type: string) => void) | undefined;
  /** Whether test.refuse takes a 2 after all. */
  accepts?: boolean;
} = {};

/** For vi.mock of the modules with what workflows are made of. */
export const withTestSteps = ({ WORKFLOW_DIRECTORY }: typeof Areas) => ({
  WORKFLOW_DIRECTORY: createDirectory([...WORKFLOW_DIRECTORY.areas, TEST_AREA]),
});
export const withTestHandlers = ({ WORKFLOW_HANDLERS }: typeof Handlers) => ({
  WORKFLOW_HANDLERS: {
    ...WORKFLOW_HANDLERS,
    step(type: string) {
      const handler = TEST_HANDLERS.steps[type] ?? WORKFLOW_HANDLERS.step(type);
      if (!handler) return undefined;
      const run: typeof handler.run = async (...args) => {
        const result = await handler.run(...args);
        disturb.after?.(type);
        return result;
      };
      return { ...handler, run };
    },
  },
});

type Step = [string, string, Record<string, unknown>];
export const listOf = (size: string): Step => ["all", "test.list", { size }];
export const eachOf = (list: string): Step => ["loop", "flow.each", { list }];
