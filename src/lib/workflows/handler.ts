import type { PoolClient } from "pg";
import type { Checked, Place } from "@/lib/automations/check";
import type { Actor } from "@/lib/auth/actor";
import type { BaseFailureReason } from "@/lib/automations/base-rules";
import type {
  AutomationPauseReason,
  FailureReason,
} from "@/lib/automations/rules";
import type { BaseComparison } from "@/lib/bases/rules";
import type { FieldValue } from "@/lib/fields/value";
import type { WorkflowStep } from "./schema";

/**
 * What an area does for the steps that it lists in its workflow.ts: it checks what somebody wants to publish and
 * carries a step out. Each area has its handlers in workflow-steps.ts, handlers.ts puts them together. Nothing else
 * here knows a single step.
 *
 * A step runs in a transaction of its own, for the account that the run acts for and within the scope of its token. It
 * reads objects anew there, through the operations that people use as well, and remembers only references and small
 * values of its own. It sends nothing itself but queues it, in the same transaction.
 */

export type Settings = WorkflowStep["settings"];

/** An object, by its type in the directory. */
export type Reference = { type: string; id: string };
/** What a step remembers for later ones, by the name of the data in the directory. */
export type StepData = Record<string, Reference | Reference[] | FieldValue>;

/** A value as it is now. */
export type Found = {
  /** Of the plain types of the directory. */
  type: string;
  /** Null when it is empty, of several values never an empty list. */
  value: FieldValue;
  /** As people read it. */
  text: () => Promise<string>;
  /** Of a date: in which time zone a day begins. */
  zone?: string;
  /** Whether it stands for that value, where the same id is not all there is to it. */
  isLike?: (wanted: string) => Promise<boolean>;
};

/** Why a step failed, besides the reasons of rules. */
export type StepFailure =
  | FailureReason
  | BaseFailureReason
  | Exclude<AutomationPauseReason, "manual" | "access_lost">
  /** What an earlier step named is not there any more. */
  | "object_unavailable"
  /** There is no date to wait for. */
  | "no_date"
  | "too_many_steps"
  | "too_many_passes";

/** The step cannot be done, now or later. Takes back what it may have done. */
export class Refused extends Error {
  constructor(readonly reason: StepFailure) {
    super(reason);
  }
}

/** The run as its step sees it. */
export type StepRun = {
  client: PoolClient;
  actor: Actor;
  runId: string;
  /** Where the workflow is. */
  place: Place;
  /** What set it off. */
  occasion: { objectType: string; objectId: string; happenedAt: string };
  /** Of the place, and of the account, where the place has none. */
  zone: string;
  accountZone: string;
  /** When the step began, which was earlier for one that had to wait. */
  since: string;
  limits: { passes: number };
  /** The object or the list of them that the data names. */
  object: (data: unknown) => Promise<Reference>;
  list: (data: unknown) => Promise<(Reference | FieldValue)[]>;
  /** The value that the data names. */
  read: (data: unknown) => Promise<Found>;
  /** The text with the data that it names. */
  text: (template: unknown) => Promise<string>;
  /** A value of a setting: what stands there, or that of the data it names. */
  value: (raw: unknown) => Promise<{ literal: unknown } | Found>;
};

/** What became of a step that did not fail. */
export type StepResult = {
  data?: StepData;
  /** The way on, "next" without it. */
  outlet?: string;
  /** Why there was nothing to do. */
  nothing?: string;
  /** It goes on then, and is asked again. */
  wakesAt?: string;
  /** What the way "each" is gone for, before "done". */
  items?: (Reference | FieldValue)[];
};

/** What is known of an object before the workflow runs. */
export type Known = { placeId?: string; tableId?: string };
export type Checking = { client: PoolClient; actor: Actor; place: Place };
/** A field that somebody added. */
export type KnownField = {
  type: string;
  list: boolean;
  /** Why it cannot be compared like that, null when it can. Values that are data are left out. */
  refuse: (
    comparison: BaseComparison,
    values: unknown[],
  ) => Promise<string | null>;
};

export type StepHandler = {
  /** Checks what the step names with the rights of whoever publishes it. Returns its settings in their normal form. */
  check?: (
    of: Checking,
    settings: Settings,
    known: (data: unknown) => Known,
  ) => Promise<Checked<Settings>>;
  /** What is known of the objects that it brings, by the name of the data. */
  knows?: (placeId: string, settings: Settings) => Record<string, Known>;
  run: (run: StepRun, settings: Settings) => Promise<StepResult>;
};
export type ObjectHandler = {
  /** Fails when the object is out of reach or has no such field. */
  read: (run: StepRun, id: string, field: string) => Promise<Found>;
  /** Null when it has no such field. Undefined when nobody can tell yet. */
  find?: (
    of: Checking,
    known: Known,
    field: string,
  ) => Promise<KnownField | null | undefined>;
};
export type AreaHandlers = {
  objects?: Record<string, ObjectHandler>;
  steps: Record<string, StepHandler>;
};
export type Handlers = {
  step: (type: string) => StepHandler | undefined;
  object: (type: string) => ObjectHandler | undefined;
};

export function createHandlers(areas: readonly AreaHandlers[]): Handlers {
  const steps = new Map(areas.flatMap((area) => Object.entries(area.steps)));
  const objects = new Map(
    areas.flatMap((area) => Object.entries(area.objects ?? {})),
  );
  return {
    step: (type) => steps.get(type),
    object: (type) => objects.get(type),
  };
}
