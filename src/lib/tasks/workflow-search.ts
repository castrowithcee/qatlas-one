import type { PoolClient } from "pg";
import type { Checked } from "@/lib/automations/check";
import { filterSchema, sortSchema } from "@/lib/workflows/check";
import { readValue } from "@/lib/workflows/data";
import { isPlain } from "@/lib/workflows/directory";
import { readConditions, wantedValues } from "@/lib/workflows/filter";
import {
  Refused,
  type Known,
  type Reference,
  type StepFailure,
  type StepHandler,
} from "@/lib/workflows/handler";
import { NOTHING_FOUND } from "@/lib/workflows/reasons";
import {
  checkTaskCondition,
  findTaskField,
  findTasks,
  isTaskSort,
} from "./find";

/** The step of a workflow that searches tasks, of one project or of all that the account sees in the workspace. */

const NO_FIELD = "Not a field of the tasks there.";

/** The tables whose entries a condition can name. */
const ENTRIES: Record<string, string> = {
  status: "task_status",
  type: "task_type",
  labels: "label",
};

type Where = Parameters<typeof findTasks>[1];
const whereOf = (workspaceId: string, projectId: unknown): Where => ({
  workspaceId,
  projectId: typeof projectId === "string" ? projectId.toLowerCase() : null,
});

/** The conditions in their normal form. */
async function checkFilter(
  client: PoolClient,
  where: Where,
  raw: unknown,
  known: (data: unknown) => Known,
): Promise<Checked<unknown[]>> {
  const conditions: unknown[] = [];
  for (const { field, comparison, values } of filterSchema.parse(raw ?? [])) {
    const given = values.map((value) => readValue(value)!);
    for (const one of given) {
      const { type } = "data" in one ? known(one.data) : {};
      if (type !== undefined && !isPlain(type)) {
        return { message: "No field of a task leads to an object." };
      }
    }
    const fixed = given.flatMap((one) =>
      "literal" in one ? [one.literal] : [],
    );
    const checked = await checkTaskCondition(client, where, {
      ...{ field, comparison, values: fixed },
    });
    if (!("ok" in checked)) return { message: checked.message };
    const normal = checked.ok.values;
    const table = ENTRIES[field];
    const named = new Set(normal.filter((value) => value !== null));
    if (table && named.size > 0) {
      const { rowCount } = await client.query(
        `SELECT 1 FROM ${table} WHERE id = ANY ($1::uuid[]) AND workspace_id = $2`,
        [[...named], where.workspaceId],
      );
      if (rowCount !== named.size) {
        return { message: `Names a value for ${field} that is not there.` };
      }
    }
    const rest = [...normal];
    conditions.push({
      ...{ field: checked.ok.field, comparison },
      values: values.map((value, at) =>
        "literal" in given[at]! ? rest.shift() : value,
      ),
    });
  }
  return { ok: conditions };
}

export const SEARCH: StepHandler = {
  knows: (_, { projectId }) => ({
    tasks: typeof projectId === "string" ? { placeId: projectId } : {},
  }),
  async check({ client, place: { workspaceId } }, settings, known) {
    const where = whereOf(workspaceId, settings.projectId);
    if (where.projectId !== null) {
      const { rowCount } = await client.query(
        "SELECT 1 FROM project WHERE id = $1 AND workspace_id = $2",
        [where.projectId, workspaceId],
      );
      if (rowCount !== 1) {
        return { message: "Not a project of this workspace that you see." };
      }
    }
    const filter = await checkFilter(client, where, settings.filter, known);
    if ("message" in filter) return filter;
    for (const { field } of sortSchema.parse(settings.sort ?? [])) {
      if (!(await isTaskSort(client, where, field))) {
        return { message: NO_FIELD };
      }
    }
    return {
      ok: {
        ...settings,
        ...(where.projectId !== null && { projectId: where.projectId }),
        ...(settings.filter !== undefined && { filter: filter.ok }),
      },
    };
  },
  async run(run, settings) {
    const { client, actor, place, limits } = run;
    const where = whereOf(place.workspaceId, settings.projectId);
    const conditions = await readConditions(
      run,
      settings,
      (field) => async (found) => {
        if (field === "title") return wantedValues(found, "text");
        if (field === "agent" && found.key !== undefined) return [found.key];
        const custom = await findTaskField(client, where, field);
        if (custom) return wantedValues(found, custom.type);
        return found.value === null ? [] : [found.value].flat();
      },
    );
    const found =
      conditions &&
      (await findTasks(actor, where, {
        match: settings.match === "any" ? "any" : "all",
        conditions,
        sort: sortSchema.parse(settings.sort ?? []),
        ...{ zone: run.accountZone, limit: limits.passes },
      }));
    if (found && found.status !== "ok") {
      const reasons: Record<typeof found.status, StepFailure> = {
        not_found: "project_unavailable",
        no_field: "field_unavailable",
        invalid: "value_unavailable",
      };
      throw new Refused(reasons[found.status]);
    }
    const tasks = (found?.ids ?? []).map((id): Reference => ({
      type: "task",
      id,
    }));
    return {
      data: { tasks, count: tasks.length, more: found?.more ?? false },
      ...(tasks.length === 0 && { nothing: NOTHING_FOUND }),
    };
  },
};
