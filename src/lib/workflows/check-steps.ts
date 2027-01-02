import {
  casesSchema,
  conditionsSchema,
  filterSchema,
  valuesSchema,
} from "./check";
import { dataInText, readDataPath, readValue } from "./data";
import { isPlain, type Setting } from "./directory";
import { WORKFLOW_DIRECTORY } from "./areas";
import type { Checking, Known, KnownField } from "./handler";
import { WORKFLOW_HANDLERS } from "./handlers";
import { triggerFirst, type Workflow } from "./schema";

/**
 * Checks a workflow without findings with the rights of the acting account: whether what it names is there and can be
 * used by whoever publishes it, and whether fields that somebody added take what they are compared with. Returns it in
 * its normal form with the trigger first, as the database expects it, or the first step that is wrong.
 */
export async function checkSteps(
  of: Checking,
  document: Workflow,
): Promise<{ ok: Workflow } | { stepId: string; message: string }> {
  const workflow = triggerFirst(
    document,
    (type) => WORKFLOW_DIRECTORY.step(type)?.kind === "trigger",
  );
  const byId = new Map(workflow.steps.map((step) => [step.id, step]));
  const brought = new Map<string, Record<string, Known>>();
  for (const { id, type, settings } of workflow.steps) {
    const { knows } = WORKFLOW_HANDLERS.step(type) ?? {};
    if (knows) {
      brought.set(id, await knows(of.place.placeId, settings, of.client));
    }
  }

  /** What is known of the object that the data names, and of which type it is. */
  const resolve = (
    raw: unknown,
  ): { type: string; known: Known; field: string | null } | null => {
    const path = readDataPath(raw);
    const source = path && byId.get(path.stepId);
    const data =
      source &&
      WORKFLOW_DIRECTORY.step(source.type)?.data.find(
        ({ name }) => name === path.name,
      );
    if (!data) return null;
    if (data.itemOf) {
      // A step never comes before itself, so this ends.
      const list = resolve(source.settings[data.itemOf]);
      return list && { ...list, field: path.field };
    }
    const known =
      brought.get(source.id)?.[data.name] ??
      // It is where another object is.
      (data.of === undefined
        ? undefined
        : resolve(source.settings[data.of])?.known);
    return { type: data.type, known: known ?? {}, field: path.field };
  };
  const knownOf = (raw: unknown): Known => {
    const found = resolve(raw);
    if (!found) return {};
    const { type, known, field } = found;
    return field === null ? { ...known, type } : known;
  };

  /**
   * The field that somebody added which the data names, null when it is not there. Undefined when it names none or nobody
   * can tell yet. compared: also one of the fields that every object has, which can know its values more closely than the
   * directory.
   */
  const fieldAt = async (raw: unknown, compared = false) => {
    const found = resolve(raw);
    const byId = found && WORKFLOW_DIRECTORY.object(found.type)?.byId;
    if (!found?.field || !byId) return undefined;
    const isAdded = found.field.startsWith(byId);
    if (!isAdded && !compared) return undefined;
    const field = await WORKFLOW_HANDLERS.object(found.type)?.find?.(
      of,
      found.known,
      found.field,
    );
    return isAdded ? field : (field ?? undefined);
  };
  const NO_FIELD = "Names a field that is not there.";
  const missing = async (...paths: unknown[]): Promise<string | null> => {
    for (const path of paths) {
      if ((await fieldAt(path)) === null) return NO_FIELD;
    }
    return null;
  };
  const dataIn = (raw: unknown): string[] => {
    const value = readValue(raw);
    return !value || "literal" in value
      ? []
      : "data" in value
        ? [value.data]
        : dataInText(value.text);
  };
  /** Why the field cannot be compared with objects that are among these. */
  const refuseObjects = async (
    field: KnownField | undefined,
    values: unknown[],
  ): Promise<string | null> => {
    for (const path of values.flatMap(dataIn)) {
      const known = knownOf(path);
      if (known.type === undefined || isPlain(known.type)) continue;
      const refused = field?.refuseObject
        ? await field.refuseObject(known)
        : "Only a field that leads to an object is compared with one.";
      if (refused) return refused;
    }
    return null;
  };
  const literals = (values: unknown[]) =>
    values.flatMap((raw) => {
      const value = readValue(raw);
      return value && "literal" in value ? [value.literal] : [];
    });

  const refuseSetting = async (
    { kind, ...setting }: Setting,
    raw: unknown,
    settings: Workflow["steps"][number]["settings"],
  ): Promise<string | null> => {
    switch (kind) {
      case "data":
        return missing(raw);
      case "text":
        return missing(...dataInText(raw as string));
      case "value":
        return missing(...dataIn(raw));
      case "filter":
        return missing(
          ...filterSchema
            .parse(raw)
            .flatMap(({ values }) => values.flatMap(dataIn)),
        );
      case "values":
        return missing(
          ...valuesSchema.parse(raw).flatMap(({ value }) => dataIn(value)),
        );
      case "person":
      case "time": {
        const [path] = dataIn(raw);
        const field = path === undefined ? undefined : await fieldAt(path);
        const wanted = kind === "person" ? "person" : "date";
        return field === null
          ? NO_FIELD
          : field && (field.list || field.type !== wanted)
            ? `Needs a field with a ${wanted}.`
            : null;
      }
      case "conditions":
        for (const { data, comparison, values } of conditionsSchema.parse(
          raw,
        )) {
          const field = await fieldAt(data, true);
          const refused =
            field === null
              ? NO_FIELD
              : ((await field?.refuse(comparison, literals(values))) ??
                (await missing(...values.flatMap(dataIn))) ??
                (await refuseObjects(field, values)));
          if (refused) return refused;
        }
        return null;
      case "cases": {
        const field = await fieldAt(
          settings[(setting as { of: string }).of],
          true,
        );
        if (field === null) return NO_FIELD;
        for (const { values } of casesSchema.parse(raw)) {
          const given = literals(values);
          const refused =
            (given.length > 0 ? await field?.refuse("eq", given) : null) ??
            (await missing(...values.flatMap(dataIn))) ??
            (await refuseObjects(field, values));
          if (refused) return refused;
        }
        return null;
      }
      default:
        return null;
    }
  };

  const steps: Workflow["steps"] = [];
  for (const step of workflow.steps) {
    const fail = (message: string) => ({ stepId: step.id, message });
    for (const setting of WORKFLOW_DIRECTORY.step(step.type)?.settings ?? []) {
      const raw = step.settings[setting.name];
      if (raw === undefined) continue;
      const refused = await refuseSetting(setting, raw, step.settings);
      if (refused) return fail(refused);
    }
    const handler = WORKFLOW_HANDLERS.step(step.type);
    if (!handler) return fail("Nothing carries out this step.");
    const checked = await handler.check?.(of, step.settings, knownOf);
    if (checked && "message" in checked) return fail(checked.message);
    steps.push(checked ? { ...step, settings: checked.ok } : step);
  }
  return { ok: { ...workflow, steps } };
}
