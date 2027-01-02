"use client";

import { useActionState } from "react";
import { useDraft } from "@/app/_ui/draft";
import { Field, Notice, SubmitButton } from "@/app/_ui/form";
import {
  WORKFLOW_LIMIT_BOUNDS,
  WORKFLOW_LIMIT_NAMES,
} from "@/lib/workflows/limits";
import { changeWorkflowLimitsAction } from "./actions";
import type { WorkflowLimitTexts } from "./workflow-limits";

export function WorkflowLimitsForm({
  texts,
  ...props
}: {
  values: WorkflowLimitTexts;
  version: string | null;
  /** The labels by name, in the language of the page. */
  texts: WorkflowLimitTexts & { hint: string; save: string };
}) {
  const [state, action, pending] = useActionState(
    changeWorkflowLimitsAction,
    null,
  );
  const { shown, form } = useDraft(props, {
    answer: state,
    unsaved: state?.entered,
    fields: ({ values }) =>
      Object.fromEntries(
        WORKFLOW_LIMIT_NAMES.map((name) => [name, [values[name]]]),
      ),
  });
  return (
    <form {...form} action={action} className="flex flex-col gap-3">
      <input type="hidden" name="version" value={shown.version ?? ""} />
      <p id="workflow-limits-hint" className="text-muted text-sm">
        {texts.hint}
      </p>
      {WORKFLOW_LIMIT_NAMES.map((name) => {
        const invalid = state?.invalid?.includes(name);
        return (
          <Field
            key={name}
            label={texts[name]}
            name={name}
            type="number"
            {...WORKFLOW_LIMIT_BOUNDS[name]}
            required
            defaultValue={shown.values[name]}
            aria-invalid={invalid || undefined}
            aria-describedby={
              invalid
                ? "workflow-limits-error workflow-limits-hint"
                : "workflow-limits-hint"
            }
          />
        );
      })}
      {state && (
        <div id="workflow-limits-error">
          <Notice tone={state.tone}>{state.message}</Notice>
        </div>
      )}
      <SubmitButton busy={pending}>{texts.save}</SubmitButton>
    </form>
  );
}
