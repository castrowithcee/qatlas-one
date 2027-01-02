import type { BaseComparison } from "@/lib/bases/rules";
import type { BaseFieldType } from "@/lib/fields/value";
import { filterSchema } from "./check";
import { asFieldValue } from "./found";
import type { Found, Settings, StepRun } from "./handler";

/** The conditions of a step that searches something, with the data of a run. */

export type Condition = {
  field: string;
  comparison: BaseComparison;
  /** Never none. */
  values: unknown[];
};

const TEXTS: readonly BaseFieldType[] = ["text", "long_text", "url", "email"];

/** What a field of this type is compared with, by data. What is empty is nothing that it could be like. */
export async function wantedValues(
  found: Found,
  type: BaseFieldType,
): Promise<unknown[]> {
  if (found.value === null) return [];
  const values = [found.value].flat();
  if (TEXTS.includes(type)) {
    const texts =
      found.type === "text" ? values.map(String) : [await found.text()];
    return texts.filter((text) => text.trim() !== "");
  }
  return type === "date"
    ? Promise.all(
        values.map((value) => asFieldValue({ ...found, value }, "date")),
      )
    : values;
}

/**
 * Null when nothing can meet them. wantedFor: what the field is compared with, by data. It is asked for each field in its
 * turn, also for one with fixed values alone.
 */
export async function readConditions(
  run: StepRun,
  { filter, match }: Settings,
  wantedFor: (field: string) => (found: Found) => Promise<unknown[]>,
): Promise<Condition[] | null> {
  const isAll = match !== "any";
  const conditions: Condition[] = [];
  let isMissed = false;
  for (const { field, comparison, values } of filterSchema.parse(
    filter ?? [],
  )) {
    const wantedBy = wantedFor(field);
    const wanted: unknown[] = [];
    for (const raw of values) {
      const given = await run.value(raw);
      wanted.push(
        ...("literal" in given ? [given.literal] : await wantedBy(given)),
      );
    }
    if (wanted.length > 0) {
      conditions.push({ field, comparison, values: wanted });
    } else if (comparison !== "ne") {
      if (isAll) return null;
      isMissed = true;
    } else if (!isAll) {
      // Everything is none of nothing.
      return [];
    }
  }
  return isMissed && conditions.length === 0 ? null : conditions;
}
