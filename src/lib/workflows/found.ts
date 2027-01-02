import type { BaseComparison } from "@/lib/bases/rules";
import { dayText, numberText } from "@/lib/bases/value-text";
import { fieldValueText } from "@/lib/fields/conversion-rules";
import {
  isCalendarDate,
  type BaseFieldType,
  type FieldValue,
} from "@/lib/fields/value";
import { toLocalTime } from "@/lib/tasks/local-time";
import type { Typed } from "./directory";
import type { Found } from "./handler";

/** Values of earlier steps: how they read as text and how they compare. Without database access. */

/** One that needs nobody to name what it stands for. */
export function plainText(type: string, value: unknown, zone?: string): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    return value.map((one) => plainText(type, one, zone)).join(", ");
  }
  if (typeof value === "number") return numberText(value, null);
  if (typeof value === "boolean") {
    return fieldValueText("checkbox", value, new Map());
  }
  const text = String(value);
  if (type !== "date") return text;
  if (isCalendarDate(text)) return dayText(text);
  const { date, time } = toLocalTime(text, zone ?? "UTC");
  return `${dayText(date)} ${time}`;
}

export const plain = (
  type: string,
  value: FieldValue,
  zone?: string,
): Found => ({
  type,
  value: Array.isArray(value) && value.length === 0 ? null : value,
  text: async () => plainText(type, value, zone),
  ...(zone !== undefined && { zone }),
});

/** The value as a field of this type takes it. What does not fit stays as it is, and the field refuses it. */
export async function asFieldValue(
  found: Found,
  type: BaseFieldType,
): Promise<FieldValue> {
  const { value } = found;
  if (value === null) return null;
  switch (type) {
    case "text":
    case "long_text":
    case "url":
    case "email":
      return found.text();
    case "date":
      return typeof value === "string" && isMoment(value)
        ? toLocalTime(value, found.zone ?? "UTC").date
        : value;
    case "multi_select":
    case "link":
    case "file":
      return [value].flat().map(String);
    default:
      return Array.isArray(value) && value.length === 1 ? value[0]! : value;
  }
}

/** Which comparisons values of a type take. "value" stands for one that is only known where the field is. */
export function takesComparison(
  { type, list }: Pick<Typed, "type"> & { list?: boolean },
  comparison: BaseComparison,
): boolean {
  if (comparison === "eq" || comparison === "ne" || type === "value") {
    return true;
  }
  if (list) return false;
  return comparison === "contains"
    ? type === "text"
    : type === "number" || type === "date";
}

/** What a value of the type is compared with, as it stands in a workflow. */
export function isComparable(type: string, value: unknown): boolean {
  switch (type) {
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "date":
      return (
        typeof value === "string" && (isCalendarDate(value) || isMoment(value))
      );
    case "value":
      return true;
    default:
      return typeof value === "string";
  }
}
const isMoment = (value: string) =>
  /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));

/** Below, above or equal. Null when they do not compare: of another type, or one of them is empty. */
function order(
  type: string,
  one: unknown,
  other: unknown,
  zone: string,
): number | null {
  if (!isComparable(type, one) || !isComparable(type, other)) return null;
  let [left, right] = [one, other] as [string | number, string | number];
  if (type === "option" || type === "person") {
    [left, right] = [String(one).toLowerCase(), String(other).toLowerCase()];
  }
  if (typeof one === "string" && typeof other === "string" && type === "date") {
    // A day is the whole of it, so a time counts as its day next to one.
    const byDay = isCalendarDate(one) || isCalendarDate(other);
    const at = (date: string) =>
      isCalendarDate(date)
        ? date
        : byDay
          ? toLocalTime(date, zone).date
          : Date.parse(date);
    [left, right] = [at(one), at(other)];
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Whether the value is like that. An empty value meets "ne" and, compared with null, "eq", and so does one that does not
 * compare with what it should be: no other comparison is met by something that is not there. Of several values one is
 * enough, with "ne" it may be none.
 */
export async function isMet(
  found: Found,
  comparison: BaseComparison,
  wanted: readonly unknown[],
): Promise<boolean> {
  const values = found.value === null ? [] : [found.value].flat();
  // Type "value": only its form tells what it is.
  const type =
    found.type !== "value"
      ? found.type
      : typeof values[0] === "number"
        ? "number"
        : typeof values[0] === "boolean"
          ? "boolean"
          : "text";
  const zone = found.zone ?? "UTC";
  const isSame = async (value: unknown, other: unknown) => {
    if (order(type, value, other, zone) === 0) return true;
    return (
      typeof other === "string" && ((await found.isLike?.(other)) ?? false)
    );
  };
  switch (comparison) {
    case "eq":
    case "ne": {
      let isOne = values.length === 0 && wanted.includes(null);
      for (const value of values) {
        for (const other of wanted) isOne ||= await isSame(value, other);
      }
      return isOne === (comparison === "eq");
    }
    case "contains":
      return (
        type === "text" &&
        wanted.some(
          (part) =>
            typeof part === "string" &&
            values.some((value) =>
              String(value).toLowerCase().includes(part.toLowerCase()),
            ),
        )
      );
    default: {
      const sign = order(type, values[0], wanted[0], zone);
      if (
        sign === null ||
        values.length > 1 ||
        !["number", "date"].includes(type)
      )
        return false;
      return {
        lt: sign < 0,
        lte: sign <= 0,
        gt: sign > 0,
        gte: sign >= 0,
      }[comparison];
    }
  }
}
