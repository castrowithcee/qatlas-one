import { TRIGGER_COMPARISONS } from "@/lib/automations/base-rules";
import {
  EVERYWHERE,
  ONE_WAY,
  type Setting,
  type StepData,
  type StepType,
  type WorkflowArea,
} from "@/lib/workflows/directory";
import { BASE_MATCHES } from "./rules";

/** What bases and their entries bring to workflows. */

const TRIGGER: Pick<StepType, "kind" | "places" | "outlets"> & {
  data: readonly StepData[];
} = {
  kind: "trigger",
  places: ["base"],
  outlets: ONE_WAY,
  data: [
    { name: "entry", type: "entry", of: "tableId" },
    { name: "table", type: "table" },
    { name: "base", type: "base" },
    { name: "day", type: "date" },
  ],
};
const TABLE: Setting = { name: "tableId", kind: "id", of: "table" };
const field = (of: string, fits: string): Setting => ({
  name: "fieldId",
  kind: "field",
  of,
  byId: "",
  fits,
});
/** The fields of a table that is named, or of what is in the data. */
const fieldsOf = (of: string, fits: string) => ({ of, byId: "", fits });
/** One or all that a search has found. */
const ENTRIES: Setting = {
  name: "entries",
  kind: "data",
  objects: ["entry"],
  several: true,
};
/** Without touching the other links of the field. */
const LINK_MODES = ["add", "remove"] as const;
const ACTION: Pick<StepType, "kind" | "places" | "outlets"> = {
  kind: "action",
  places: EVERYWHERE,
  outlets: ONE_WAY,
};

const WANTED: Setting = {
  name: "value",
  kind: "value",
  of: "fieldId",
  optional: true,
};

export const BASE_WORKFLOW = {
  area: "bases",
  objects: [
    {
      type: "entry",
      fields: [{ name: "name", type: "text" }],
      byId: "values.",
    },
    { type: "table", fields: [{ name: "name", type: "text" }] },
    { type: "base", fields: [{ name: "name", type: "text" }] },
  ],
  steps: [
    { ...TRIGGER, type: "entry.created", settings: [TABLE] },
    { ...TRIGGER, type: "entry.changed", settings: [TABLE] },
    {
      ...TRIGGER,
      type: "entry.field_changed",
      settings: [
        TABLE,
        field("tableId", "watched"),
        {
          name: "comparison",
          kind: "choice",
          choices: TRIGGER_COMPARISONS,
          optional: true,
        },
        WANTED,
      ],
    },
    {
      ...TRIGGER,
      type: "entry.choice_changed",
      settings: [TABLE, field("tableId", "choice"), WANTED],
    },
    {
      ...TRIGGER,
      type: "entry.date_reached",
      settings: [TABLE, field("tableId", "date")],
    },
    {
      ...TRIGGER,
      type: "entry.button_pressed",
      settings: [TABLE, field("tableId", "button")],
    },
    { ...TRIGGER, type: "entry.form_submitted", settings: [TABLE] },
    {
      type: "entry.set_field",
      kind: "action",
      places: EVERYWHERE,
      settings: [
        { name: "entry", kind: "data", objects: ["entry"] },
        field("entry", "settable"),
        { name: "value", kind: "value", of: "fieldId" },
      ],
      outlets: ONE_WAY,
      data: [],
    },
    {
      ...ACTION,
      type: "entry.search",
      settings: [
        TABLE,
        {
          name: "match",
          kind: "choice",
          choices: BASE_MATCHES,
          optional: true,
        },
        {
          ...{ name: "filter", kind: "filter", optional: true },
          ...fieldsOf("tableId", "compared"),
        },
        {
          ...{ name: "sort", kind: "sort", optional: true },
          ...fieldsOf("tableId", "sorted"),
        },
      ],
      data: [
        { name: "entries", type: "entry", list: true, of: "tableId" },
        { name: "count", type: "number" },
        { name: "more", type: "boolean" },
      ],
    },
    {
      ...ACTION,
      type: "entry.create",
      settings: [
        TABLE,
        {
          ...{ name: "values", kind: "values", optional: true },
          ...fieldsOf("tableId", "written"),
        },
      ],
      data: [{ name: "entry", type: "entry", of: "tableId" }],
    },
    {
      ...ACTION,
      type: "entry.change",
      settings: [
        ENTRIES,
        { name: "values", kind: "values", ...fieldsOf("entries", "written") },
      ],
      data: [],
    },
    {
      ...ACTION,
      type: "entry.link",
      settings: [
        ENTRIES,
        field("entries", "link"),
        { name: "mode", kind: "choice", choices: LINK_MODES },
        { name: "targets", kind: "value", of: "fieldId", objects: true },
      ],
      data: [],
    },
    { ...ACTION, type: "entry.delete", settings: [ENTRIES], data: [] },
  ],
} as const satisfies WorkflowArea;
