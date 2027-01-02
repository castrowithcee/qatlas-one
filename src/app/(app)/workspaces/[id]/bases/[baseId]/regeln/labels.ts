import type { WorkflowBaseTrigger } from "@/lib/automations/base-rules";
import type { BaseActionType, TriggerKind } from "./draft";

export const TRIGGER_LABELS: Record<TriggerKind, string> = {
  "entry.created": "Neuer Eintrag",
  "entry.field_changed": "Feld geändert",
  "entry.choice_changed": "Auswahl gewechselt",
  "entry.date_reached": "Datum erreicht",
  "entry.button_pressed": "Knopf gedrückt",
};
/** With those that only a workflow has. */
export const ALL_TRIGGER_LABELS: Record<WorkflowBaseTrigger["type"], string> = {
  ...TRIGGER_LABELS,
  "entry.changed": "Eintrag geändert",
  "entry.form_submitted": "Formular ausgefüllt",
};
export const ACTION_LABELS: Record<BaseActionType, string> = {
  set_field: "Feld im Eintrag setzen",
  create_task: "Aufgabe anlegen",
  notify: "Person benachrichtigen",
  call_webhook: "Webhook auslösen",
};
