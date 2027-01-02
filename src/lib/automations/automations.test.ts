import { describe, expect, it } from "vitest";
import { TITLE_MAX_LENGTH } from "@/lib/tasks/rules";
import { BASE_FAILURE_REASONS, BASE_PLACEHOLDERS } from "./base-rules";
import {
  checkTitleTemplate,
  customFieldId,
  fitTitle,
  isSettableField,
  isTriggerField,
  readFieldValue,
} from "./rules";

const id = "0b6f5c1e-1111-4222-8333-444455556666";

describe("the title of a new task", () => {
  it("takes known placeholders only", () => {
    expect(
      checkTitleTemplate("  {Name}  prüfen ({Projekt}, {Datum}) "),
    ).toEqual({ title: "{Name} prüfen ({Projekt}, {Datum})" });
    for (const title of ["{name}", "{Name} {Foo}", "{}", "{ Name }"]) {
      expect(checkTitleTemplate(title), title).toHaveProperty("message");
    }
    expect(checkTitleTemplate("Klammer { allein }x{")).toHaveProperty(
      "message",
    );
    expect(checkTitleTemplate("Klammer { allein")).toHaveProperty("title");
    expect(checkTitleTemplate("  ")).toHaveProperty("message");
    expect(checkTitleTemplate("x".repeat(TITLE_MAX_LENGTH + 1))).toHaveProperty(
      "message",
    );
  });

  it("stays one line within the longest title", () => {
    const long = fitTitle(`Prüfen: ${"x".repeat(TITLE_MAX_LENGTH)}`);
    expect(long).toHaveLength(TITLE_MAX_LENGTH);
    expect(long.startsWith("Prüfen: x")).toBe(true);
    // No half of a character that takes two.
    const cut = fitTitle(`a${"🎄".repeat(300)}`);
    expect(cut).toHaveLength(TITLE_MAX_LENGTH - 1);
    expect(cut.isWellFormed()).toBe(true);
    expect(fitTitle(" a\n b x ")).toBe("a b x");
  });
});

describe("a rule of a base", () => {
  it("has placeholders of its own", () => {
    const title = "{Name} in {Tabelle}, {Base} am {Datum}";
    expect(checkTitleTemplate(title, BASE_PLACEHOLDERS)).toEqual({ title });
    expect(checkTitleTemplate("{Projekt}", BASE_PLACEHOLDERS)).toHaveProperty(
      "message",
    );
    expect(checkTitleTemplate(title)).toHaveProperty("message");
  });

  it("knows nothing of tasks that set it off", () => {
    expect(BASE_FAILURE_REASONS).not.toContain("task_unavailable");
    expect(BASE_FAILURE_REASONS).toContain("entry_unavailable");
  });
});

describe("the fields of a rule", () => {
  it("are those of the history, status and dates each on one side only", () => {
    expect(isTriggerField("deadline")).toBe(true);
    expect(isTriggerField("status")).toBe(false);
    expect(isTriggerField("description")).toBe(false);
    expect(isSettableField("status")).toBe(true);
    // Reaching a date that a rule set would set off the next one.
    expect(isSettableField("deadline")).toBe(false);
    expect(isSettableField("constructor")).toBe(false);
    expect(customFieldId(`customFields.${id.toUpperCase()}`)).toBe(id);
    expect(customFieldId("customFields.x")).toBeNull();
    expect(customFieldId(id)).toBeNull();
  });

  it("take values in the form a task carries them", () => {
    expect(readFieldValue("status", id.toUpperCase())).toBe(id);
    expect(readFieldValue("status", null)).toBeUndefined();
    expect(readFieldValue("assignee", null)).toBeNull();
    expect(readFieldValue("type", "x")).toBeUndefined();
    expect(readFieldValue("priority", "high")).toBe("high");
    expect(readFieldValue("priority", "hoch")).toBeUndefined();
    expect(readFieldValue("milestone", "true")).toBeUndefined();
    expect(readFieldValue("milestone", false)).toBe(false);
    expect(readFieldValue("labels", [id, id.toUpperCase()])).toEqual([id]);
    expect(readFieldValue("labels", id)).toBeUndefined();
  });
});
