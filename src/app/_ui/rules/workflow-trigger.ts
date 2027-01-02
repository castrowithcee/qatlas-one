import texts from "@/i18n/messages/de/workflows.json";

/**
 * The trigger of a workflow that is no rule, for pages that are not translated yet. Undefined for one that is not known.
 * Not for the browser, which would load all texts of workflows.
 */
export function workflowTriggerLabel(type: string): string | undefined {
  let found: unknown = texts.steps;
  for (const part of [...type.split("."), "label"]) {
    found =
      typeof found === "object" && found !== null && Object.hasOwn(found, part)
        ? (found as Record<string, unknown>)[part]
        : undefined;
  }
  return typeof found === "string" ? found : undefined;
}
