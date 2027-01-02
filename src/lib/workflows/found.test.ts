import { describe, expect, it } from "vitest";
import type { BaseComparison } from "@/lib/bases/rules";
import type { FieldValue } from "@/lib/fields/value";
import { WORKFLOW_DIRECTORY } from "./areas";
import { asFieldValue, isMet, plain } from "./found";
import { WORKFLOW_HANDLERS } from "./handlers";

const BERLIN = "Europe/Berlin";
const met = (
  type: string,
  value: FieldValue,
  comparison: BaseComparison,
  ...wanted: unknown[]
) => isMet(plain(type, value, BERLIN), comparison, wanted);

describe("a comparison", () => {
  it.each<[string, FieldValue, BaseComparison, unknown, boolean]>([
    ["number", 5, "lt", 12, true],
    ["number", 12, "lt", 12, false],
    ["number", 12, "gte", 12, true],
    ["number", 5, "eq", "5", false],
    ["number", 5, "ne", "5", true],
    ["text", "Weißwein", "contains", "WEIN", true],
    ["text", "a", "eq", "A", false],
    ["option", "0B6F", "eq", "0b6f", true],
    ["boolean", false, "eq", false, true],
    ["date", "2027-01-31", "lt", "2027-02-01", true],
    // A time is on the day that it is where the field is.
    ["date", "2027-01-30T23:30:00Z", "eq", "2027-01-31", true],
    ["date", "2027-01-30T23:30:00Z", "gt", "2027-01-30T22:00:00Z", true],
    ["option", ["a", "b"], "eq", "b", true],
    ["option", ["a", "b"], "ne", "b", false],
    ["value", 5, "gt", 4, true],
    ["value", "b", "gt", "a", false],
  ])("of %s %j %s %j", async (type, value, comparison, wanted, expected) => {
    expect(await met(type, value, comparison, wanted)).toBe(expected);
  });

  it("is met by nothing that is empty but ne and being empty", async () => {
    for (const [type, value] of [
      ["number", 5],
      ["text", "x"],
      ["date", "2027-01-31"],
      ["boolean", false],
    ] as const) {
      for (const comparison of [
        "eq",
        "lt",
        "lte",
        "gt",
        "gte",
        "contains",
      ] as const) {
        expect(await met(type, null, comparison, value), comparison).toBe(
          false,
        );
      }
      expect(await met(type, null, "ne", value)).toBe(true);
      expect(await met(type, null, "eq", null)).toBe(true);
      expect(await met(type, null, "ne", null)).toBe(false);
      expect(await met(type, value, "eq", null)).toBe(false);
      expect(await met(type, value, "ne", null)).toBe(true);
    }
    expect(await met("option", [], "eq", null)).toBe(true);
    // Compared with data that is empty.
    expect(await met("text", "x", "eq")).toBe(false);
    expect(await met("text", "x", "ne")).toBe(true);
  });

  it("takes one of several values", async () => {
    expect(await met("option", "b", "eq", "a", "b")).toBe(true);
    expect(await met("option", "b", "ne", "a", "b")).toBe(false);
  });
});

describe("a value of an earlier step", () => {
  it("reads as people write it", async () => {
    const text = (type: string, value: FieldValue) =>
      plain(type, value, BERLIN).text();
    expect(await text("date", "2027-01-31")).toBe("31.01.2027");
    expect(await text("date", "2027-01-31T08:05:00Z")).toBe("31.01.2027 09:05");
    expect(await text("number", 1234.5)).toBe("1.234,5");
    expect(await text("boolean", true)).toBe("Ja");
    expect(await text("text", null)).toBe("");
  });

  it("takes the form of the field that it goes into", async () => {
    const into = (
      type: Parameters<typeof asFieldValue>[1],
      of: string,
      value: FieldValue,
    ) => asFieldValue(plain(of, value, BERLIN), type);
    expect(await into("text", "number", 5)).toBe("5");
    expect(await into("date", "date", "2027-01-30T23:30:00Z")).toBe(
      "2027-01-31",
    );
    expect(await into("multi_select", "option", "a")).toEqual(["a"]);
    expect(await into("single_select", "option", ["a"])).toBe("a");
    expect(await into("number", "text", null)).toBeNull();
  });
});

describe("the handlers", () => {
  it("carry out every step and read every object in the directory", () => {
    for (const { steps, objects = [] } of WORKFLOW_DIRECTORY.areas) {
      for (const { type } of steps) {
        expect(WORKFLOW_HANDLERS.step(type), type).toBeDefined();
      }
      for (const { type } of objects) {
        expect(WORKFLOW_HANDLERS.object(type), type).toBeDefined();
      }
    }
  });
});
