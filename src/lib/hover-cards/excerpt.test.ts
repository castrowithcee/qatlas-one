import { expect, it } from "vitest";
import { excerpt } from "./excerpt";

it("keeps the first lines without Markdown", () => {
  expect(excerpt("# Plan\n\nFilter **tauschen**\n- [x] Druck\n- mehr")).toBe(
    "Plan\nFilter tauschen\nDruck",
  );
});

it.each([
  ":ref[Geheim]{task=abc}",
  ":ref[Geheim \\[intern\\] Plan]{task=abc}",
  ":ref[Plan [A] Geheim]{page=abc}",
  "::embed{board=abc}",
])("names nothing of what a directive stands for: %s", (directive) => {
  expect(excerpt(`Siehe ${directive} dazu`)).toBe("Siehe … dazu");
});

it("reads only the start of a long description", () => {
  const label = `:ref[${"Geheim ".repeat(2000)}]{task=abc}`;
  expect(excerpt(`Plan\n${label}`)).toBe("Plan");
});
