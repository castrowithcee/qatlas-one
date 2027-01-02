import type { PoolClient } from "pg";
import {
  checkFixedValue,
  checkNewTaskValue,
  checkTrigger,
  NO_FIELD,
  refuseProject,
} from "@/lib/automations/check";
import {
  customFieldId,
  fitTitle,
  isDateField,
  isId,
  type AutomationTrigger,
  type FailureReason,
} from "@/lib/automations/rules";
import { checkFieldFilter } from "@/lib/fields";
import {
  isCalendarDate,
  type FieldType,
  type FieldValue,
} from "@/lib/fields/value";
import { clientHasProjectPermission } from "@/lib/permissions";
import { readValue } from "@/lib/workflows/data";
import { asFieldValue, plain, takesComparison } from "@/lib/workflows/found";
import {
  Refused,
  selectNamed,
  type AreaHandlers,
  type Found,
  type Settings,
  type StepHandler,
  type StepRun,
} from "@/lib/workflows/handler";
import {
  changeTask,
  createTask,
  selectTask,
  type ChangeTaskResult,
  type TaskField,
} from ".";
import { actorLabel } from "./actor-label";
import { getComment } from "./comments";
import { selectInTaskLists } from "./lists";
import { PRIORITY_LABELS, type TaskDate } from "./rules";
import { shortIdSql } from "./short-id";
import { personSql } from "./sql";

/** Carrying out what projects and their tasks bring to workflows, see workflow.ts. */

const MAX_COMMENT_TITLE = 200;

const PLAIN: Record<FieldType, string> = {
  text: "text",
  number: "number",
  date: "date",
  checkbox: "boolean",
  single_select: "option",
  multi_select: "option",
  person: "person",
};

/** The names of these, in their order. */
async function namesOf(
  client: PoolClient,
  table: "task_status" | "task_type" | "label" | "field_option",
  ids: FieldValue,
): Promise<string> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT x.name FROM ${table} x WHERE x.id::text = ANY ($1::text[])
      ORDER BY array_position($1::text[], x.id::text)`,
    [[ids].flat()],
  );
  return rows.map(({ name }) => name).join(", ");
}
export async function personName(
  client: PoolClient,
  id: FieldValue,
): Promise<string> {
  const { rows } = await client.query<{ person: { name: string } | null }>(
    `SELECT ${personSql("$1::uuid")} AS person`,
    [id],
  );
  return rows[0]?.person?.name ?? "";
}

async function customValue(
  { client, accountZone }: StepRun,
  fieldId: string,
  value: FieldValue,
): Promise<Found> {
  const { rows } = await client.query<{ type: FieldType }>(
    "SELECT type FROM field_definition WHERE id = $1",
    [fieldId],
  );
  if (!rows[0]) throw new Refused("field_unavailable");
  const type = PLAIN[rows[0].type];
  const found = plain(type, value, accountZone);
  return value === null || (type !== "option" && type !== "person")
    ? found
    : {
        ...found,
        text: () =>
          type === "person"
            ? personName(client, value)
            : namesOf(client, "field_option", value),
      };
}

async function readTask(
  run: StepRun,
  id: string,
  field: string,
): Promise<Found> {
  const { client, accountZone } = run;
  const customId = customFieldId(field);
  const name = customId === null ? (field as TaskField) : "customFields";
  const task = await selectTask(client, id, [name]);
  if (!task) throw new Refused("task_unavailable");
  if (customId !== null) {
    const value = task.customFields![customId] ?? null;
    return customValue(run, customId, value);
  }
  const named = (
    table: "task_status" | "task_type" | "label",
    value: FieldValue,
  ): Found => ({
    ...plain("option", value),
    text: async () => (value === null ? "" : namesOf(client, table, value)),
  });
  switch (field) {
    case "status":
    case "type": {
      const value = task[field] ?? null;
      return {
        ...named(field === "status" ? "task_status" : "task_type", value),
        // What is named can be of another list than that of the task.
        isLike: async (wanted) =>
          value !== null &&
          isId(wanted) &&
          (await selectLike(client, field, wanted, value)) ===
            wanted.toLowerCase(),
      };
    }
    case "labels":
      return named("label", task.labels!);
    case "priority":
      return {
        ...plain("option", task.priority!),
        text: async () => PRIORITY_LABELS[task.priority!],
      };
    case "assignee":
      return {
        ...plain("person", task.assignee!),
        text: async () =>
          task.assignee ? personName(client, task.assignee) : "",
      };
    case "agent":
      return {
        ...plain("person", task.agent?.account.id ?? null),
        text: async () => task.agent?.name ?? "",
      };
    case "planned":
    case "deadline": {
      const date = task[field] as TaskDate | null;
      const value = date && ("at" in date ? date.at : date.date);
      return plain("date", value, accountZone);
    }
    default:
      return plain(
        field === "milestone" ? "boolean" : "text",
        task[field as "title" | "milestone"]!,
      );
  }
}

/** What stands for the status or type of a task in the list of the wanted one. */
async function selectLike(
  client: PoolClient,
  field: "status" | "type",
  wanted: string,
  value: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    "SELECT app.as_listed_with($1, to_jsonb($2::text), to_jsonb($3::text)) #>> '{}' AS id",
    [field, wanted.toLowerCase(), value],
  );
  return rows[0]!.id;
}

async function readComment(
  { actor }: StepRun,
  id: string,
  field: string,
): Promise<Found> {
  const comment = await getComment(actor, id);
  if (!comment || comment.body === null) {
    throw new Refused("comment_unavailable");
  }
  if (field === "text") return plain("text", comment.body);
  const { author } = comment;
  return author.type === "import"
    ? { ...plain("person", null), text: async () => author.name }
    : {
        ...plain("person", author.account?.id ?? null),
        text: async () => actorLabel(author),
      };
}

const TRIGGER: Omit<StepHandler, "check"> = {
  knows: (placeId) => ({ task: { placeId }, project: { placeId } }),
  async run({ client, occasion, place, accountZone }) {
    const { rows } = await client.query<{ day: string }>(
      `SELECT to_char($3::timestamptz AT TIME ZONE $4, 'YYYY-MM-DD') AS day
         FROM task t JOIN task_project tp ON tp.task_id = t.id AND tp.project_id = $2
        WHERE t.id = $1 AND t.deleted_at IS NULL`,
      [occasion.objectId, place.placeId, occasion.happenedAt, accountZone],
    );
    if (!rows[0]) throw new Refused("task_unavailable");
    return {
      data: {
        task: { type: "task", id: occasion.objectId },
        project: { type: "project", id: place.placeId },
        day: rows[0].day,
      },
    };
  },
};
const trigger = (type: AutomationTrigger["type"]): StepHandler => ({
  ...TRIGGER,
  async check({ client, place }, settings) {
    const checked = await checkTrigger(client, place, {
      type,
      ...settings,
    } as AutomationTrigger);
    if ("status" in checked) return { message: checked.message };
    const { field, value } = checked.ok;
    return {
      ok: {
        ...(field !== null && { field }),
        ...(value !== null && { value: JSON.parse(value) as unknown }),
      },
    };
  },
});

/** A trigger that brings one more object, null when there is none any more. */
const withObject = (
  type: "section" | "comment",
  select: (run: StepRun, settings: Settings) => Promise<string | null>,
): Omit<StepHandler, "check"> => ({
  knows: (placeId) => ({
    ...{ task: { placeId }, project: { placeId } },
    [type]: { placeId },
  }),
  async run(run, settings) {
    const { data } = await TRIGGER.run(run, settings);
    const id = await select(run, settings);
    return { data: { ...data, [type]: id === null ? null : { type, id } } };
  },
});

const SECTION_ENTERED: StepHandler = {
  ...withObject("section", async ({ client, occasion, place }, settings) => {
    const { sectionId } = settings;
    if (typeof sectionId === "string") return sectionId;
    const { rows } = await client.query<{ id: string | null }>(
      "SELECT section_id AS id FROM task_project WHERE task_id = $1 AND project_id = $2",
      [occasion.objectId, place.placeId],
    );
    return rows[0]?.id ?? null;
  }),
  async check({ client, place }, settings) {
    const { sectionId } = settings;
    if (typeof sectionId !== "string") return { ok: {} };
    const { rowCount } = await client.query(
      "SELECT 1 FROM project_section WHERE id = $1 AND project_id = $2",
      [sectionId, place.placeId],
    );
    return rowCount === 1
      ? { ok: { sectionId: sectionId.toLowerCase() } }
      : { message: "Not a section of this project." };
  },
};

const COMMENTED = withObject("comment", async ({ client, runId }) => {
  // A test is about a task alone and takes the last comment that is there.
  const { rows } = await client.query<{ id: string }>(
    `SELECT c.id FROM automation_run w
       JOIN task_comment c ON c.task_id = w.object_id AND c.deleted_at IS NULL
        AND (w.occasion = 'event:' || c.id OR starts_with(w.occasion, 'test:'))
      WHERE w.id = $1 ORDER BY c.created_at DESC, c.id DESC LIMIT 1`,
    [runId],
  );
  if (!rows[0]) throw new Refused("comment_unavailable");
  return rows[0].id;
});

const REFUSALS: Partial<Record<ChangeTaskResult["status"], FailureReason>> = {
  not_found: "not_editable",
  forbidden: "not_editable",
  invalid: "value_unavailable",
  incomplete: "missing_fields",
};
/** What is not foreseen counts as an error and is tried again. */
const refusal = (status: ChangeTaskResult["status"]): Error => {
  const reason = REFUSALS[status];
  return reason ? new Refused(reason) : new Error(`Unexpected: ${status}`);
};

const CUSTOM_TYPE = "SELECT type FROM field_definition WHERE id = $1";

/** A day, or a time in the zone that the data comes with. */
function asTaskDate(value: unknown, timeZone: string): TaskDate | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Refused("value_unavailable");
  return isCalendarDate(value) ? { date: value } : { at: value, timeZone };
}

/** What the field is set to, in the form that it takes. */
async function newValue(
  run: StepRun,
  taskId: string,
  field: string,
  raw: unknown,
): Promise<unknown> {
  const given = await run.value(raw);
  if (isDateField(field)) {
    return "literal" in given
      ? asTaskDate(given.literal, run.accountZone)
      : asTaskDate(given.value, given.zone ?? run.accountZone);
  }
  let value: unknown;
  if ("literal" in given) value = given.literal;
  else if (field === "labels") value = [given.value ?? []].flat();
  else {
    const id = customFieldId(field);
    const type =
      id &&
      (await run.client.query<{ type: FieldType }>(CUSTOM_TYPE, [id])).rows[0]
        ?.type;
    value = type ? await asFieldValue(given, type) : given.value;
  }
  // The workflow names an entry of the list of its project, the task may have other lists.
  if ((field === "status" || field === "type") && typeof value === "string") {
    value = isId(value)
      ? await selectInTaskLists(run.client, taskId, field, value)
      : null;
    if (value === null) throw new Refused("value_unavailable");
  }
  return value;
}

const isDay = (value: unknown) =>
  value === null || (typeof value === "string" && isCalendarDate(value));

const SET_FIELD: StepHandler = {
  async check({ client, place }, settings, known) {
    const value = readValue(settings.value);
    const isDate = isDateField(settings.field);
    if (isDate && value && "literal" in value && !isDay(value.literal)) {
      return { message: "Only a day as YYYY-MM-DD, or null for none." };
    }
    const { placeId } = known(settings.task);
    // Nobody can tell yet where the task will be.
    if (placeId === undefined) return { ok: settings };
    if (!(await clientHasProjectPermission(client, placeId, "project.edit"))) {
      return { message: "Only a task that you may edit." };
    }
    if (isDate) return { ok: settings };
    // Of data only the field can be checked, with the empty value that it always takes or refuses by itself.
    const field = settings.field as string;
    if (!value || !("literal" in value)) {
      const found = await findField(client, place.workspaceId, placeId, field);
      return found === null ? { message: NO_FIELD } : { ok: settings };
    }
    const checked = await checkNewTaskValue(
      client,
      { ...place, placeId },
      field,
      value.literal,
    );
    return "message" in checked
      ? checked
      : { ok: { ...settings, ...checked.ok } };
  },
  async run(run, settings) {
    const { client, actor } = run;
    const { id } = await run.object(settings.task);
    const field = settings.field as string;
    // Finds the task only with the right to change it. The lock keeps its version until the end.
    const locked = await client.query<{ version: number }>(
      "SELECT version FROM task WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
      [id],
    );
    if (!locked.rows[0]) {
      throw new Refused(
        (await selectTask(client, id, ["id"]))
          ? "not_editable"
          : "task_unavailable",
      );
    }
    const { version } = locked.rows[0];
    const value = await newValue(run, id, field, settings.value);
    const customId = customFieldId(field);
    const changed = await changeTask(actor, id, {
      ...(customId === null
        ? { [field]: value }
        : { customFields: { [customId]: value } }),
      version,
    });
    if (changed.status !== "changed") throw refusal(changed.status);
    return changed.task.version === version ? { nothing: "unchanged" } : {};
  },
};

const CREATE: StepHandler = {
  async check({ client, place }, settings) {
    const refused = await refuseProject(
      client,
      place.workspaceId,
      settings.projectId,
    );
    return (
      refused ?? {
        ok: {
          ...settings,
          projectId: (settings.projectId as string).toLowerCase(),
        },
      }
    );
  },
  knows: (_, { projectId }) => ({ task: { placeId: projectId as string } }),
  async run(run, { projectId, title }) {
    const created = await createTask(run.actor, projectId as string, {
      title: fitTitle(await run.text(title)),
    });
    if (created.status === "created") {
      return { data: { task: { type: "task", id: created.task.id } } };
    }
    throw created.status === "invalid" || created.status === "incomplete"
      ? refusal(created.status)
      : new Refused("project_unavailable");
  },
};

/** Null when the tasks of the project have no such field. */
async function findField(
  client: PoolClient,
  workspaceId: string,
  placeId: string,
  field: string,
) {
  const id = customFieldId(field);
  const type = id
    ? (
        await client.query<{ type: FieldType }>(
          `SELECT d.type FROM project_field b JOIN field_definition d ON d.id = b.definition_id AND NOT d.archived
            WHERE b.project_id = $1 AND b.target = 'task' AND b.definition_id = $2`,
          [placeId, id],
        )
      ).rows[0]?.type
    : null;
  if (type === undefined) return null;
  const isFixed = ["status", "type", "priority", "labels"].includes(field);
  const as = {
    type: type === null ? "value" : PLAIN[type],
    list: type === "multi_select",
  };
  return {
    ...as,
    async refuse(
      comparison: Parameters<typeof takesComparison>[1],
      values: unknown[],
    ): Promise<string | null> {
      if (!takesComparison(as, comparison)) {
        return `A field of type ${type} has no '${comparison}'.`;
      }
      const given = values.filter((value) => value !== null);
      if (id) {
        if (comparison === "contains") return null;
        const checked = await checkFieldFilter(
          client,
          { projectId: placeId },
          { [id]: given },
        );
        return checked.status === "invalid" ? checked.message : null;
      }
      if (!isFixed) return null;
      for (const value of given) {
        const checked = await checkFixedValue(
          client,
          { placeId, workspaceId },
          field as "status",
          field === "labels" ? [value] : value,
        );
        if ("message" in checked) return checked.message;
      }
      return null;
    },
  };
}

export const TASK_HANDLERS: AreaHandlers = {
  objects: {
    task: {
      name: (client, ids) =>
        selectNamed(
          client,
          `SELECT t.id, t.title, ${shortIdSql("t.id")} AS "shortId" FROM task t WHERE t.id = ANY ($1::uuid[]) AND t.deleted_at IS NULL`,
          ids,
        ),
      read: readTask,
      find: async ({ client, place }, { placeId }, field) =>
        placeId === undefined
          ? undefined
          : findField(client, place.workspaceId, placeId, field),
    },
    project: {
      name: (client, ids) =>
        selectNamed(
          client,
          "SELECT id, name AS title FROM project WHERE id = ANY ($1::uuid[])",
          ids,
        ),
      async read({ client }, id) {
        const { rows } = await client.query<{ name: string }>(
          "SELECT name FROM project WHERE id = $1",
          [id],
        );
        if (!rows[0]) throw new Refused("project_unavailable");
        return plain("text", rows[0].name);
      },
    },
    section: {
      name: (client, ids) =>
        selectNamed(
          client,
          "SELECT id, name AS title FROM project_section WHERE id = ANY ($1::uuid[])",
          ids,
        ),
      async read({ client }, id) {
        const { rows } = await client.query<{ name: string }>(
          "SELECT name FROM project_section WHERE id = $1",
          [id],
        );
        if (!rows[0]) throw new Refused("object_unavailable");
        return plain("text", rows[0].name);
      },
    },
    comment: {
      // Only how it begins.
      name: (client, ids) =>
        selectNamed(
          client,
          `SELECT id, left(body, ${MAX_COMMENT_TITLE}) AS title FROM task_comment
            WHERE id = ANY ($1::uuid[]) AND deleted_at IS NULL`,
          ids,
        ),
      read: readComment,
    },
  },
  steps: {
    "task.created": trigger("task.created"),
    "task.added": TRIGGER,
    "task.section_entered": SECTION_ENTERED,
    "task.status_changed": trigger("task.status_changed"),
    "task.field_changed": trigger("task.field_changed"),
    "task.changed": TRIGGER,
    "task.commented": COMMENTED,
    "task.planned_reached": trigger("task.planned_reached"),
    "task.deadline_reached": trigger("task.deadline_reached"),
    "task.set_field": SET_FIELD,
    "task.create": CREATE,
  },
};
