import { z } from "zod";
import { isId } from "@/lib/automations/rules";
import {
  BASE_COMPARISONS,
  MAX_CONDITION_VALUES,
  MAX_CONDITIONS,
  MAX_SORT_FIELDS,
} from "@/lib/bases/rules";
import type { PlaceKind } from "@/lib/permissions";
import { dataInText, readDataPath, readValue } from "./data";
import {
  isPlain,
  outletsOf,
  type Directory,
  type Setting,
  type StepType,
  type Typed,
} from "./directory";
import { isComparable, takesComparison } from "./found";
import { createGraph } from "./graph";
import { NAME, type Workflow, type WorkflowStep } from "./schema";

/**
 * What a workflow still lacks before it can be published, without database access. Whether the objects it names exist and
 * a field takes its value is checked with the rights of whoever publishes it.
 */

export const FINDING_CODES = [
  "no_trigger",
  "several_triggers",
  "trigger_not_first",
  "no_action",
  "unknown_step",
  "wrong_place",
  "circle",
  "unreachable",
  "unknown_outlet",
  "missing_setting",
  "unknown_setting",
  "invalid_setting",
  /** No such step or data. */
  "unknown_data",
  /** It exists, but the step does not come before on every way. */
  "unavailable_data",
  /** It is known there, but not what this setting takes. */
  "unfit_data",
  /** The data is none that compares like that. */
  "unfit_comparison",
  /** It follows both on a pass of a repetition and after the repetition. */
  "in_and_after",
] as const;
export type FindingCode = (typeof FINDING_CODES)[number];

export type Finding = {
  code: FindingCode;
  /** Null when it is about the workflow as a whole. */
  stepId: string | null;
  setting: string | null;
  /** What is meant, such as the outlet or the data that is not known. */
  value: string | null;
};

/** More of them than one workflow lets a person read only cost whoever asks. */
export const MAX_FINDINGS = 200;

const comparisonShape = {
  comparison: z.enum(BASE_COMPARISONS),
  values: z.array(z.unknown()).min(1).max(MAX_CONDITION_VALUES),
};
const fitsComparison = ({
  comparison,
  values,
}: z.output<z.ZodObject<typeof comparisonShape>>) =>
  comparison === "eq" ||
  comparison === "ne" ||
  (!values.includes(null) &&
    (comparison === "contains" || values.length === 1));
export const conditionsSchema = z
  .array(
    z
      .strictObject({ data: z.string(), ...comparisonShape })
      .refine(fitsComparison),
  )
  .max(MAX_CONDITIONS);

const namesOnce = (all: { field: string }[]) =>
  new Set(all.map(({ field }) => field.toLowerCase())).size === all.length;
export const filterSchema = z
  .array(
    z
      .strictObject({ field: z.string(), ...comparisonShape })
      .refine(fitsComparison),
  )
  .max(MAX_CONDITIONS);
export const sortSchema = z
  .array(
    z.strictObject({ field: z.string(), descending: z.boolean().optional() }),
  )
  .max(MAX_SORT_FIELDS)
  .refine(namesOnce);
/** More fields than anybody fills in by a workflow. */
const MAX_VALUES = 200;
export const valuesSchema = z
  .array(z.strictObject({ field: z.string(), value: z.unknown() }))
  .max(MAX_VALUES)
  .refine(namesOnce);
/** As many ways as somebody can tell apart on a canvas. */
export const MAX_CASES = 50;
export const casesSchema = z
  .array(
    z.strictObject({
      outlet: z.string().regex(NAME),
      values: z.array(z.unknown()).min(1).max(MAX_CONDITION_VALUES),
    }),
  )
  .max(MAX_CASES);
export const TIME_UNITS = ["minutes", "hours", "days", "weeks"] as const;
export const durationSchema = z.strictObject({
  amount: z.int().min(1).max(10_000),
  unit: z.enum(TIME_UNITS),
});

const isMissing = ({ kind }: Setting, value: unknown) =>
  value === undefined ||
  // Null is a value: the field is empty.
  (kind !== "value" &&
    (value === null ||
      (typeof value === "string" && value.trim() === "") ||
      (Array.isArray(value) && value.length === 0)));

export function checkWorkflow(
  workflow: Workflow,
  place: PlaceKind,
  directory: Directory,
): Finding[] {
  const { steps, connections } = workflow;
  const findings: Finding[] = [];
  const add = (
    code: FindingCode,
    stepId: string | null,
    setting: string | null = null,
    value: string | null = null,
  ) => {
    // Once for each place, however often a text repeats it.
    const isKnown = findings.some(
      (one) =>
        one.code === code &&
        one.stepId === stepId &&
        one.setting === setting &&
        one.value === value,
    );
    if (!isKnown && findings.length < MAX_FINDINGS) {
      findings.push({ code, stepId, setting, value });
    }
  };

  const types = new Map<string, StepType | undefined>(
    steps.map(({ id, type }) => [id, directory.step(type)]),
  );
  const byId = new Map(steps.map((step) => [step.id, step]));
  const triggers = steps.filter(({ id }) => types.get(id)?.kind === "trigger");
  const followed = new Set(connections.map(({ to }) => to));
  // Without a trigger whatever nothing leads to, so that the rest is still checked in a useful way.
  const starts = (
    triggers.length > 0 ? triggers : steps.filter(({ id }) => !followed.has(id))
  ).map(({ id }) => id);
  const graph = createGraph(workflow, starts);
  const repetitions = steps
    .filter(({ id }) => types.get(id)?.data.some(({ itemOf }) => itemOf))
    .map(({ id }) => id);

  /** What is at the path, null after telling what is wrong with it. */
  const resolve = (
    raw: unknown,
    at: WorkflowStep,
    setting: string,
  ): Typed | null => {
    const wrong = (code: FindingCode) => {
      add(code, at.id, setting, String(raw).slice(0, 200));
      return null;
    };
    const path = readDataPath(raw);
    const source = path && byId.get(path.stepId);
    if (!path || !source) return wrong("unknown_data");
    const type = types.get(source.id);
    // That step has a finding of its own.
    if (!type) return null;
    const data = type.data.find(({ name }) => name === path.name);
    if (!data) return wrong("unknown_data");
    if (!graph.isBefore(source.id, at.id, data.outlet)) {
      return wrong("unavailable_data");
    }
    const found: Typed = data.itemOf
      ? { type: itemType(source, data.itemOf) }
      : data;
    if (path.field === null) return found;
    const object = directory.object(found.type);
    // Of something that is not known more closely.
    if (!object && found.type === "value" && data.itemOf) return found;
    if (!object || found.list) return wrong("unknown_data");
    const field = object.fields.find(({ name }) => name === path.field);
    if (field) return field;
    return object.byId !== undefined &&
      path.field.startsWith(object.byId) &&
      isId(path.field.slice(object.byId.length))
      ? { type: "value" }
      : wrong("unknown_data");
  };
  /** Steps whose list is being looked up, which could lead back to them. */
  const open = new Set<string>();
  const itemType = (step: WorkflowStep, setting: string): string => {
    const path = readDataPath(step.settings[setting]);
    const source = path && byId.get(path.stepId);
    const data =
      source &&
      types.get(source.id)?.data.find(({ name }) => name === path.name);
    if (!data || open.has(step.id)) return "value";
    if (!data.itemOf) return data.type;
    open.add(step.id);
    const type = itemType(source, data.itemOf);
    open.delete(step.id);
    return type;
  };

  const expect = (
    raw: unknown,
    at: WorkflowStep,
    setting: string,
    fits: (found: Typed) => boolean,
  ) => {
    const found = resolve(raw, at, setting);
    if (!found || fits(found)) return found;
    add("unfit_data", at.id, setting, String(raw));
    return null;
  };
  const isOneOf =
    (...wanted: string[]) =>
    ({ type, list }: Typed) =>
      !list && wanted.includes(type);
  const isValue = ({ type }: Typed) => isPlain(type);

  const checkText = (text: string, at: WorkflowStep, setting: string) => {
    for (const data of dataInText(text)) expect(data, at, setting, isValue);
  };
  /** objects: whether the data can be something that a field leads to. */
  const checkValue = (
    raw: unknown,
    at: WorkflowStep,
    setting: string,
    objects = false,
  ) => {
    const value = readValue(raw);
    if (!value) add("invalid_setting", at.id, setting);
    else if ("data" in value) {
      expect(value.data, at, setting, objects ? () => true : isValue);
    } else if ("text" in value) checkText(value.text, at, setting);
  };

  /** Values that something is compared with. */
  const checkWanted = (
    values: unknown[],
    found: Typed | null,
    at: WorkflowStep,
    setting: string,
  ) => {
    const isLink = !found || ["option", "value"].includes(found.type);
    for (const raw of values) {
      checkValue(raw, at, setting, isLink);
      const value = readValue(raw);
      if (
        found &&
        value &&
        "literal" in value &&
        value.literal !== null &&
        !isComparable(found.type, value.literal)
      ) {
        add("invalid_setting", at.id, setting);
      }
    }
  };

  const isFieldOf = (
    { names, byId }: Extract<Setting, { byId: string }>,
    raw: unknown,
  ) =>
    typeof raw === "string" &&
    (names?.includes(raw) ||
      (raw.startsWith(byId) && isId(raw.slice(byId.length))));

  const checkSetting = (setting: Setting, raw: unknown, at: WorkflowStep) => {
    const { name } = setting;
    const invalid = () => add("invalid_setting", at.id, name);
    switch (setting.kind) {
      case "text":
        if (typeof raw !== "string" || raw.length > setting.maxLength) {
          return invalid();
        }
        return checkText(raw, at, name);
      case "choice":
        return setting.choices.some((choice) => choice === raw)
          ? undefined
          : invalid();
      case "id":
        return isId(raw) ? undefined : invalid();
      case "field":
        return isFieldOf(setting, raw) ? undefined : invalid();
      case "filter":
      case "sort":
      case "values": {
        const parsed = {
          filter: filterSchema,
          sort: sortSchema,
          values: valuesSchema,
        }[setting.kind].safeParse(raw);
        if (!parsed.success) return invalid();
        for (const one of parsed.data) {
          if (!isFieldOf(setting, one.field)) return invalid();
          // What the field is, shows with the rights of whoever publishes.
          if ("values" in one) checkWanted(one.values, null, at, name);
          if ("value" in one) checkValue(one.value, at, name, true);
        }
        return;
      }
      case "value":
        return checkValue(raw, at, name, setting.objects);
      case "person": {
        const value = readValue(raw);
        if (value && "data" in value) {
          return expect(value.data, at, name, isOneOf("person", "value"));
        }
        return value && "literal" in value && isId(value.literal)
          ? undefined
          : invalid();
      }
      case "data": {
        const { objects, list, several } = setting;
        if (typeof raw !== "string") return invalid();
        return expect(raw, at, name, (found) =>
          objects
            ? (several || found.list === list) &&
              (objects.length > 0
                ? objects.includes(found.type)
                : !isPlain(found.type))
            : isPlain(found.type),
        );
      }
      case "conditions": {
        const parsed = conditionsSchema.safeParse(raw);
        if (!parsed.success) return invalid();
        for (const { data, comparison, values } of parsed.data) {
          const found = expect(data, at, name, isValue);
          if (found && !takesComparison(found, comparison)) {
            add("unfit_comparison", at.id, name, comparison);
          }
          checkWanted(values, found, at, name);
        }
        return;
      }
      case "cases": {
        const parsed = casesSchema.safeParse(raw);
        const outlets = outletsOf(types.get(at.id)!, at);
        if (!parsed.success || new Set(outlets).size < outlets.length) {
          return invalid();
        }
        const of = at.settings[setting.of];
        // What is wrong with that one is told there, and once.
        const source =
          typeof of === "string" ? resolve(of, at, setting.of) : null;
        for (const { values } of parsed.data) {
          checkWanted(values, source, at, name);
        }
        return;
      }
      case "time": {
        if (durationSchema.safeParse(raw).success) return;
        const value = readValue(raw);
        return value && "data" in value
          ? expect(value.data, at, name, isOneOf("date", "value"))
          : invalid();
      }
    }
  };

  if (triggers.length === 0) add("no_trigger", null);
  for (const step of steps) {
    const { id, settings } = step;
    const type = types.get(id);
    if (type?.kind === "trigger") {
      if (step !== triggers[0]) add("several_triggers", id);
      if (followed.has(id)) add("trigger_not_first", id);
      if (triggers.length === steps.length && step === triggers[0]) {
        add("no_action", id);
      }
    }
    if (graph.isInCircle(id)) add("circle", id);
    else if (repetitions.some((each) => graph.isInAndAfter(each, id))) {
      add("in_and_after", id);
    }
    if (triggers.length > 0 && !graph.reachable.has(id)) add("unreachable", id);
    if (!type) {
      add("unknown_step", id, null, step.type);
      continue;
    }
    if (!type.places.includes(place)) add("wrong_place", id);
    const outlets = outletsOf(type, step);
    for (const { from, outlet } of connections) {
      if (from === id && !outlets.includes(outlet)) {
        add("unknown_outlet", id, null, outlet);
      }
    }
    for (const setting of type.settings) {
      const value = settings[setting.name];
      if (!isMissing(setting, value)) checkSetting(setting, value, step);
      else if (!setting.optional) add("missing_setting", id, setting.name);
    }
    for (const name of Object.keys(settings)) {
      if (!type.settings.some((setting) => setting.name === name)) {
        add("unknown_setting", id, null, name);
      }
    }
  }
  return findings;
}
