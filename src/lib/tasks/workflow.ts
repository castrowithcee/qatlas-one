import {
  DATE_FIELDS,
  SETTABLE_FIELDS,
  TRIGGER_FIELDS,
} from "@/lib/automations/rules";
import {
  EVERYWHERE,
  ONE_WAY,
  type Setting,
  type StepData,
  type StepType,
  type WorkflowArea,
} from "@/lib/workflows/directory";

import { BASE_MATCHES } from "@/lib/bases/rules";
import {
  COMMENT_MAX_LENGTH,
  DESCRIPTION_MAX_LENGTH,
  TASK_CONDITION_FIELDS,
  TASK_CONDITION_SORTS,
} from "./rules";

/** What projects and their tasks bring to workflows. */

const BY_ID = "customFields.";
/** Longer than a title, as the places for data take more room than what they stand for. */
const MAX_TITLE_TEXT = 5_000;

const DATA: readonly StepData[] = [
  { name: "task", type: "task" },
  { name: "project", type: "project" },
  { name: "day", type: "date" },
];
const TRIGGER: Pick<StepType, "kind" | "places" | "outlets" | "data"> = {
  kind: "trigger",
  places: ["project"],
  outlets: ONE_WAY,
  data: DATA,
};

const ACTION: Pick<StepType, "kind" | "places" | "outlets"> = {
  kind: "action",
  places: EVERYWHERE,
  outlets: ONE_WAY,
};
const TASK: Setting = { name: "task", kind: "data", objects: ["task"] };
/** One or all that a search has found. */
const TASKS: Setting = {
  name: "tasks",
  kind: "data",
  objects: ["task"],
  several: true,
};
const PROJECT: Setting = { name: "projectId", kind: "id", of: "project" };
/** One of the project that the step names, or of one that the parent is in. */
const SECTION: Setting = {
  name: "sectionId",
  kind: "id",
  of: "section",
  optional: true,
};
const TITLE: Setting = {
  name: "title",
  kind: "text",
  maxLength: MAX_TITLE_TEXT,
};
const DESCRIPTION: Setting = {
  name: "description",
  kind: "text",
  maxLength: DESCRIPTION_MAX_LENGTH,
  optional: true,
};
const WRITTEN = [...SETTABLE_FIELDS, "agent", ...DATE_FIELDS];
const values = (
  of: string,
  names: readonly string[],
  optional?: true,
): Setting => ({
  ...{ name: "values", kind: "values", ...(optional && { optional }) },
  ...{ of, names, byId: BY_ID, fits: "written" },
});

export const TASK_WORKFLOW = {
  area: "tasks",
  objects: [
    {
      type: "task",
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "option" },
        { name: "statusCategory", type: "option" },
        { name: "type", type: "option" },
        { name: "priority", type: "option" },
        { name: "milestone", type: "boolean" },
        { name: "labels", type: "option", list: true },
        { name: "assignee", type: "person" },
        { name: "agent", type: "person" },
        { name: "planned", type: "date" },
        { name: "deadline", type: "date" },
      ],
      byId: BY_ID,
    },
    { type: "project", fields: [{ name: "name", type: "text" }] },
    { type: "section", fields: [{ name: "name", type: "text" }] },
    {
      type: "comment",
      fields: [
        { name: "text", type: "text" },
        { name: "author", type: "person" },
      ],
    },
  ],
  steps: [
    { ...TRIGGER, type: "task.created", settings: [] },
    { ...TRIGGER, type: "task.added", settings: [] },
    {
      ...TRIGGER,
      type: "task.section_entered",
      settings: [
        { name: "sectionId", kind: "id", of: "section", optional: true },
      ],
      data: [...DATA, { name: "section", type: "section" }],
    },
    {
      ...TRIGGER,
      type: "task.status_changed",
      settings: [
        { name: "value", kind: "value", field: "status", optional: true },
      ],
    },
    {
      ...TRIGGER,
      type: "task.field_changed",
      settings: [
        {
          name: "field",
          kind: "field",
          names: TRIGGER_FIELDS,
          byId: BY_ID,
          fits: "watched",
        },
        { name: "value", kind: "value", of: "field", optional: true },
      ],
    },
    { ...TRIGGER, type: "task.changed", settings: [] },
    {
      ...TRIGGER,
      type: "task.commented",
      settings: [],
      data: [...DATA, { name: "comment", type: "comment" }],
    },
    { ...TRIGGER, type: "task.planned_reached", settings: [] },
    { ...TRIGGER, type: "task.deadline_reached", settings: [] },
    {
      ...ACTION,
      type: "task.set_field",
      settings: [
        TASK,
        {
          name: "field",
          kind: "field",
          of: "task",
          names: [...SETTABLE_FIELDS, ...DATE_FIELDS],
          byId: BY_ID,
          fits: "settable",
        },
        { name: "value", kind: "value", of: "field" },
      ],
      data: [],
    },
    {
      ...ACTION,
      type: "task.search",
      settings: [
        { ...PROJECT, optional: true },
        {
          name: "match",
          kind: "choice",
          choices: BASE_MATCHES,
          optional: true,
        },
        {
          ...{ name: "filter", kind: "filter", optional: true },
          ...{ of: "projectId", names: TASK_CONDITION_FIELDS, byId: BY_ID },
          fits: "compared",
        },
        {
          ...{ name: "sort", kind: "sort", optional: true },
          ...{ of: "projectId", names: TASK_CONDITION_SORTS, byId: BY_ID },
          fits: "sorted",
        },
      ],
      data: [
        { name: "tasks", type: "task", list: true, of: "projectId" },
        { name: "count", type: "number" },
        { name: "more", type: "boolean" },
      ],
    },
    {
      ...ACTION,
      type: "task.create",
      // With a project and a title alone it is the action of a rule.
      settings: [
        ...[PROJECT, TITLE, DESCRIPTION],
        values("projectId", WRITTEN, true),
        SECTION,
      ],
      data: [{ name: "task", type: "task", of: "projectId" }],
    },
    {
      ...ACTION,
      type: "task.create_subtask",
      settings: [
        { ...TASK, name: "parent" },
        ...[TITLE, DESCRIPTION],
        values("parent", WRITTEN, true),
        SECTION,
      ],
      data: [{ name: "task", type: "task", of: "parent" }],
    },
    {
      ...ACTION,
      type: "task.change",
      settings: [TASKS, values("tasks", ["title", ...WRITTEN])],
      data: [],
    },
    {
      ...ACTION,
      type: "task.comment",
      settings: [
        TASK,
        { name: "text", kind: "text", maxLength: COMMENT_MAX_LENGTH },
      ],
      data: [{ name: "comment", type: "comment" }],
    },
    {
      ...ACTION,
      type: "task.move_to_section",
      settings: [TASKS, PROJECT, SECTION],
      data: [],
    },
    {
      ...ACTION,
      type: "task.add_to_project",
      settings: [TASKS, PROJECT, SECTION],
      data: [],
    },
    {
      ...ACTION,
      type: "task.move_to_project",
      settings: [
        TASKS,
        { ...PROJECT, name: "fromProjectId" },
        ...[PROJECT, SECTION],
      ],
      data: [],
    },
  ],
} as const satisfies WorkflowArea;
