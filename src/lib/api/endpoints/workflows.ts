import { z } from "zod";
import {
  AUTOMATION_PAUSE_REASONS,
  MAX_AUTOMATIONS,
} from "@/lib/automations/rules";
import type { PlaceKind } from "@/lib/permissions";
import { FINDING_CODES } from "@/lib/workflows/check";
import { RUN_STATES, WORKFLOW_REASONS } from "@/lib/workflows/reasons";
import { MAX_WORKFLOW_BYTES, workflowSchema } from "@/lib/workflows/schema";
import { versionField, type Endpoint } from "../contract";
import { listQuery } from "../query";
import { linkedId } from "../task-ids";
import { actorSchema } from "./aufgaben";
import { time } from "./automatisierung";
import { personalParamsSchema } from "./persoenlich";
import { nextCursor, teamspaceParamsSchema } from "./projektwissen";
import {
  baseParamsSchema,
  projectParamsSchema,
  workspaceParamsSchema,
} from "./zugriff";

const placeKind = z.enum(["project", "base", "teamspace", "personal"]);
const account = z.object({ id: z.uuid(), name: z.string() });
const publication = {
  number: z.int().meta({ description: "Counts from 1." }),
  publishedAt: time.nullable().meta({
    description: "ISO 8601 in UTC, null for what was there before versions.",
  }),
  publishedBy: account.nullable(),
  tokenName: z.string().nullable().meta({
    description: "The name of the agent whose token published it.",
  }),
};
const trigger = z.string().nullable().meta({
  description:
    "The type of the trigger step, of what runs or else of the draft. Null while there is none.",
});
const version = z.int().meta({ description: "Needed to change it." });

const workflowShape = {
  id: z.uuid(),
  place: z.object({ kind: placeKind, id: z.uuid() }),
  name: z.string().meta({
    description: "Empty for one that is called after what it does.",
  }),
  trigger,
  active: z.boolean(),
  pausedAt: time.nullable(),
  pauseReason: z
    .enum([...AUTOMATION_PAUSE_REASONS, "base_restricted"])
    .nullable()
    .meta({ description: "Why it is off, null while it is on." }),
  account: account.meta({
    description:
      "The account it acts for, of one that was never published who created it.",
  }),
  tokenName: z.string().nullable(),
  published: z.object(publication).nullable().meta({
    description: "What runs, null before the first publication.",
  }),
  hasDraft: z.boolean().meta({
    description: "Something is changed that is not published.",
  }),
  lastRun: z
    .object({ status: z.enum(["done", "failed"]), finishedAt: time })
    .nullable(),
  createdAt: time,
  version,
};
export const workflowStateSchema = z.object(workflowShape);

const findingSchema = z.object({
  code: z.enum(FINDING_CODES),
  stepId: z
    .string()
    .nullable()
    .meta({ description: "Null for the workflow as a whole." }),
  setting: z.string().nullable(),
  value: z.string().nullable(),
  message: z.string(),
});
const findings = z.array(findingSchema).meta({
  description:
    "What still keeps the draft, or what runs when there is none, from being published. Empty when nothing does.",
});
const document = workflowSchema.meta({
  description:
    "The steps and their connections. A project, section, webhook or table that this account does not see is null, sending the null back keeps it. Without position unless asked for.",
});
const toldShape = { ...workflowShape, findings };
export const workflowWrittenSchema = z.object(toldShape);
export const workflowDetailSchema = z.object({ ...toldShape, document });

export const positionsQuerySchema = z.strictObject({
  positions: z.enum(["true", "false"]).optional().meta({
    description:
      "true: with the position of every step, those without one arranged. Default false.",
  }),
});

export const WORKFLOW_CORE_FIELDS = [
  "id",
  "name",
  "place",
  "trigger",
  "active",
  "pauseReason",
  "hasDraft",
  "published",
  "lastRun",
  "version",
] as const;
export const workflowListQuerySchema = listQuery(
  Object.keys(workflowShape),
  WORKFLOW_CORE_FIELDS,
);
export const workflowCursorSchema = z.object({
  key: z.string().regex(/^\d{1,18}$/),
  id: z.uuid(),
});

const trashedShape = {
  id: z.uuid(),
  name: z.string(),
  trigger,
  deletedAt: time,
  deletedOn: z.string().meta({ description: "UTC, YYYY-MM-DD." }),
  deletedBy: actorSchema.nullable(),
  restorableUntil: time.nullable().meta({
    description: "ISO 8601 in UTC. null when the trash has no end.",
  }),
  version: z.int(),
};
export const WORKFLOW_TRASH_FIELDS = Object.keys(trashedShape);
export const workflowTrashListQuerySchema = listQuery(
  WORKFLOW_TRASH_FIELDS,
  WORKFLOW_TRASH_FIELDS,
);

export const WORKFLOW_VERSION_FIELDS = Object.keys(publication);
export const workflowVersionListQuerySchema = listQuery(
  WORKFLOW_VERSION_FIELDS,
  WORKFLOW_VERSION_FIELDS,
);
export const workflowVersionCursorSchema = z.object({
  number: z.int().positive(),
});

const shownObject = z.looseObject({
  type: z.string().meta({ description: "As in the workflow directory." }),
  state: z.enum(["visible", "hidden", "new"]).meta({
    description:
      "hidden: this account cannot read it, or it is gone. new: a test would have made it.",
  }),
  id: z.uuid().nullable(),
  title: z.string().nullable().meta({
    description: "Empty for an entry without a name, null for a hidden object.",
  }),
});
/** An object, the first ones of a list with their number, or a plain value. */
const shownData = z.record(z.string(), z.unknown());
const reason = z.enum(WORKFLOW_REASONS).nullable();
const message = z
  .string()
  .nullable()
  .meta({ description: "The reason in words." });
const pass = z.array(z.int()).meta({
  description:
    "From 1, the last number is the pass of the innermost repetition. Empty outside of one.",
});
const durationMs = z.number().nullable();
const runShape = {
  id: z.uuid(),
  status: z.enum(RUN_STATES).meta({
    description:
      "queued: has not begun yet. waiting: for the time in wakesAt. canceled: the workflow was switched off, changed or could not act any more.",
  }),
  reason: reason.meta({
    description:
      "Why it failed or was canceled, of one that is done why there was nothing to do.",
  }),
  message,
  trigger: z.string().nullable(),
  object: shownObject.meta({ description: "What set it off." }),
  pressedBy: account.nullable().meta({
    description: "Who pressed the button that set it off.",
  }),
  pressedByToken: z.string().nullable(),
  happenedAt: time,
  startedAt: time.nullable(),
  finishedAt: time.nullable(),
  durationMs,
  wakesAt: time.nullable(),
  workflowVersion: z.int().nullable().meta({
    description:
      "The published version that it goes through, also after a newer one. Null before it begins.",
  }),
  stepCount: z.int().meta({ description: "With the trigger." }),
  repeatedAt: time.nullable().meta({
    description: "When somebody last let it go on after it had failed.",
  }),
  repeatedBy: account.nullable(),
  repeatable: z.boolean(),
  version: z.int().meta({ description: "Needed to repeat it." }),
};
export const workflowRunSchema = z.object(runShape);
const runDetailSchema = workflowRunSchema.extend({
  failures: z
    .array(z.object({ stepId: z.string(), pass, reason, message }))
    .meta({ description: "The steps that failed, at most the first 20." }),
});
export const WORKFLOW_RUN_CORE_FIELDS = [
  "id",
  "status",
  "message",
  "object",
  "happenedAt",
  "durationMs",
  "workflowVersion",
  "version",
] as const;
export const workflowRunListQuerySchema = listQuery(
  Object.keys(runShape),
  WORKFLOW_RUN_CORE_FIELDS,
).extend({
  status: z.enum(RUN_STATES).optional().meta({
    description: "Only runs in this state.",
  }),
});
export const workflowRunCursorSchema = z.object({
  seq: z.string().regex(/^\d{1,18}$/),
});

const stepShape = {
  stepId: z.string(),
  pass,
  outlet: z.string().nullable().meta({
    description:
      "The way it left by. Of a repetition each while passes are to come.",
  }),
  reason: reason.meta({
    description: "Why it failed or had nothing to do.",
  }),
  message,
  passCount: z.int().nullable().meta({
    description: "How many passes a repetition has.",
  }),
  uses: shownData.meta({
    description: "The objects it worked with, by the name of the setting.",
  }),
  data: shownData.meta({
    description:
      "What it brought for later steps, by its name in the directory. Objects as in object of a run, of a list count and the first items.",
  }),
};
const runStepShape = {
  number: z.int().meta({
    description: "Counts up in the order in which the steps began, with gaps.",
  }),
  ...stepShape,
  status: z.enum(["running", "done", "failed", "canceled"]),
  startedAt: time,
  finishedAt: time.nullable(),
  durationMs,
};
export const WORKFLOW_RUN_STEP_FIELDS = Object.keys(runStepShape);
export const workflowRunStepListQuerySchema = listQuery(
  WORKFLOW_RUN_STEP_FIELDS,
  WORKFLOW_RUN_STEP_FIELDS,
);
export const workflowRunStepCursorSchema = z.object({
  number: z.int().positive(),
});

export const workflowTestSchema = z.strictObject({
  object: z
    .strictObject({
      type: z.string().max(40).meta({
        description:
          "The type of the first data of the trigger in the directory, such as task or entry.",
      }),
      id: linkedId(),
    })
    .meta({ description: "What would set it off." }),
});
const testSchema = z.object({
  outcome: z.enum(["done", "failed", "stopped"]),
  reason,
  message,
  stopReason: z.enum(["too_many_steps", "too_long"]).nullable().meta({
    description:
      "A test ends early after 200 steps or a few seconds. The steps until then are told.",
  }),
  source: z.enum(["draft", "published"]),
  steps: z.array(
    z.object({
      ...stepShape,
      status: z.enum(["done", "failed", "stopped"]),
      wakesAt: time
        .nullable()
        .meta({ description: "Until when it would wait." }),
      values: z
        .array(
          z.object({ data: z.string(), value: z.unknown(), text: z.string() }),
        )
        .meta({ description: "The data that it read and what it was." }),
      texts: z.record(z.string(), z.string()).meta({
        description:
          "Texts with their data put in, by the name of the setting.",
      }),
    }),
  ),
});

export const workflowParamsSchema = z.object({ workflowId: z.uuid() });
export const workflowRunParamsSchema = workflowParamsSchema.extend({
  runId: z.uuid(),
});
export const workflowRepetitionSchema = z.strictObject({
  version: versionField,
});
export const workflowVersionParamsSchema = workflowParamsSchema.extend({
  number: z.coerce.number().int().min(1).max(999_999_999),
});

const name = z
  .string()
  .max(200)
  .refine((value) => !value.includes("\0"), "Holds a NUL.");
export const workflowCreationSchema = z.strictObject({
  name: name.optional(),
  document: workflowSchema,
  publish: z.boolean().optional().meta({
    description:
      "true: publish it at once. If that is refused, nothing is created.",
  }),
});
const change = z.strictObject({
  version: versionField,
  name: name.optional(),
  document: workflowSchema.optional().meta({
    description:
      "Takes the place of the draft. A step without position keeps the one of the step with its id.",
  }),
});
const isChange = (sent: { name?: string | undefined; document?: unknown }) =>
  (sent.name ?? sent.document) !== undefined;
export const workflowChangeSchema = change.refine(
  isChange,
  "Send name or document.",
);
/** As the route reads it, which reads the document apart to name what is wrong with it. */
export const workflowChangeBodySchema = change
  .extend({ document: z.unknown().optional() })
  .refine(isChange, "Send name or document.");
export const workflowPublicationSchema = z.strictObject({
  version: versionField,
});
export const workflowSwitchSchema = z.strictObject({
  version: versionField,
  active: z.boolean().meta({ description: "false switches it off." }),
});

const directorySchema = z.object({
  kinds: z.array(z.object({ kind: z.string(), help: z.string() })),
  types: z.array(z.looseObject({ type: z.string(), label: z.string() })),
  areas: z.array(z.object({ area: z.string(), label: z.string() })),
  steps: z.array(
    z.looseObject({
      type: z.string(),
      kind: z.enum(["trigger", "control", "action"]),
      area: z.string(),
      places: z.array(placeKind),
      label: z.string(),
      help: z.string(),
      settings: z.array(
        z.looseObject({
          name: z.string(),
          kind: z.string(),
          label: z.string(),
        }),
      ),
      outlets: z.array(z.looseObject({})),
      data: z.array(z.looseObject({ name: z.string(), label: z.string() })),
    }),
  ),
});

const MANAGE = "Needs the permission to manage the place.";
const WRITE = `${MANAGE} A token needs the level manage for the area of the place besides its right.`;
const page = (item: z.ZodObject) =>
  z.object({ data: z.array(item.partial()), nextCursor });
const WORKFLOW = "/api/v1/workflows/{workflowId}";

const PLACES: {
  kind: PlaceKind;
  noun: string;
  path: string;
  params: Endpoint["params"];
}[] = [
  {
    kind: "project",
    noun: "project",
    path: "/api/v1/projects/{projectId}",
    params: projectParamsSchema,
  },
  {
    kind: "base",
    noun: "base",
    path: "/api/v1/bases/{baseId}",
    params: baseParamsSchema,
  },
  {
    kind: "teamspace",
    noun: "teamspace",
    path: "/api/v1/teamspaces/{teamspaceId}",
    params: teamspaceParamsSchema,
  },
  {
    kind: "personal",
    noun: "personal area",
    path: "/api/v1/personal-areas/{personalId}",
    params: personalParamsSchema,
  },
];

const placeEndpoints = PLACES.flatMap(({ noun, path, params }): Endpoint[] => [
  {
    method: "GET",
    path: `${path}/workflows`,
    summary: `The workflows of a ${noun}`,
    description: `The oldest first, without their steps. Rules are workflows too. ${MANAGE}`,
    params,
    query: workflowListQuerySchema,
    responses: { 200: page(workflowStateSchema) },
  },
  {
    method: "POST",
    path: `${path}/workflows`,
    right: "automate",
    summary: `Add a workflow to a ${noun}`,
    description: `It starts as a draft that does nothing. At most ${MAX_AUTOMATIONS} per place, a document has at most ${MAX_WORKFLOW_BYTES} bytes. Positions are not needed. The types of steps and what they take are in GET /api/v1/workflow-directory. A document that is no workflow answers 400 naming step and path. The answer tells what is still missing to publish it. With publish it is published at once, and 422 workflow_incomplete with workflowFindings if it cannot. ${WRITE}`,
    params,
    body: workflowCreationSchema,
    responses: { 201: workflowWrittenSchema },
    errors: [409, 422],
  },
  {
    method: "GET",
    path: `${path}/trash/workflows`,
    summary: `The deleted workflows of a ${noun}`,
    description: `The last deleted one first. ${MANAGE}`,
    params,
    query: workflowTrashListQuerySchema,
    responses: { 200: page(z.object(trashedShape)) },
  },
]);

export const workflowsEndpoints: Endpoint[] = [
  ...placeEndpoints,
  {
    method: "GET",
    path: "/api/v1/workspaces/{workspaceId}/workflows",
    summary: "The workflows of a workspace",
    description:
      "Those of all places that the account manages, the oldest first, without their steps. Personal areas of others are never among them.",
    params: workspaceParamsSchema,
    query: workflowListQuerySchema,
    responses: { 200: page(workflowStateSchema) },
  },
  {
    method: "GET",
    path: "/api/v1/workflow-directory",
    summary: "What workflows can be made of",
    description:
      "Triggers and steps with their settings, ways out and the data that later steps can use.",
    responses: { 200: directorySchema },
  },
  {
    method: "GET",
    path: WORKFLOW,
    summary: "A workflow",
    description: `The draft, or what runs when there is no draft. ${MANAGE}`,
    params: workflowParamsSchema,
    query: positionsQuerySchema,
    responses: { 200: workflowDetailSchema },
  },
  {
    method: "PATCH",
    path: WORKFLOW,
    right: "automate",
    summary: "Rename a workflow or change its draft",
    description: `The name counts at once, the document only once it is published. What runs goes on. ${WRITE}`,
    params: workflowParamsSchema,
    body: workflowChangeSchema,
    responses: { 200: workflowWrittenSchema },
    errors: [409],
    versioned: true,
  },
  {
    method: "DELETE",
    path: WORKFLOW,
    right: "automate",
    summary: "Move a workflow to the trash",
    description: `With its log and versions. What still waits is dropped. Needs the version in If-Match. ${WRITE}`,
    params: workflowParamsSchema,
    responses: { 204: null },
    versioned: true,
  },
  {
    method: "POST",
    path: `${WORKFLOW}/publish`,
    right: "automate",
    summary: "Publish the draft",
    description: `From then on it runs, acting for this account. The first time it is switched on, later one that is off stays off. 422 workflow_incomplete with workflowFindings when something is missing, 400 when what it names cannot be used by this account, 409 without a draft. ${WRITE}`,
    params: workflowParamsSchema,
    body: workflowPublicationSchema,
    responses: { 200: workflowStateSchema },
    errors: [409, 422],
    versioned: true,
  },
  {
    method: "POST",
    path: `${WORKFLOW}/switch`,
    right: "automate",
    summary: "Switch a workflow on or off",
    description: `From then on it acts for this account. 409 when it was never published, 400 when what it names cannot be used. ${WRITE}`,
    params: workflowParamsSchema,
    body: workflowSwitchSchema,
    responses: { 200: workflowStateSchema },
    errors: [409],
    versioned: true,
  },
  {
    method: "POST",
    path: `${WORKFLOW}/restore`,
    right: "automate",
    summary: "Restore a workflow from the trash",
    description: `It comes back switched off. 409 when the place has as many as it takes or its button has another one. ${WRITE}`,
    params: workflowParamsSchema,
    responses: { 200: workflowStateSchema },
    errors: [409],
  },
  {
    method: "GET",
    path: `${WORKFLOW}/versions`,
    summary: "What was published of a workflow",
    description: `The latest first. ${MANAGE}`,
    params: workflowParamsSchema,
    query: workflowVersionListQuerySchema,
    responses: { 200: page(z.object(publication)) },
  },
  {
    method: "GET",
    path: `${WORKFLOW}/versions/{number}`,
    summary: "One published version",
    description: MANAGE,
    params: workflowVersionParamsSchema,
    query: positionsQuerySchema,
    responses: { 200: z.object({ ...publication, document }) },
  },
  {
    method: "GET",
    path: `${WORKFLOW}/runs`,
    summary: "The runs of a workflow",
    description: `The last one that was set off first. They are kept for 30 days after their end. ${MANAGE}`,
    params: workflowParamsSchema,
    query: workflowRunListQuerySchema,
    responses: { 200: page(workflowRunSchema) },
  },
  {
    method: "GET",
    path: `${WORKFLOW}/runs/{runId}`,
    summary: "A run of a workflow",
    description: `With the steps that failed. Its whole way is in GET ${WORKFLOW}/runs/{runId}/steps, what the steps are in the version that it names. ${MANAGE}`,
    params: workflowRunParamsSchema,
    responses: { 200: runDetailSchema },
  },
  {
    method: "GET",
    path: `${WORKFLOW}/runs/{runId}/steps`,
    summary: "The way of a run",
    description: `Every step in every pass, the first one first. An object has a title only for who may read it. The log holds nothing of what an object says. ${MANAGE}`,
    params: workflowRunParamsSchema,
    query: workflowRunStepListQuerySchema,
    responses: { 200: page(z.object(runStepShape)) },
  },
  {
    method: "POST",
    path: `${WORKFLOW}/runs/{runId}/repeat`,
    right: "automate",
    summary: "Let a failed run go on",
    description: `From the step that failed, with the version, the account and the token that it began with. What was done stays done, of a repetition only the passes that failed are gone through again. Each failure once: 409 when somebody did it already, when the workflow is off, at rest or in the trash, or when that account may not act any more. ${WRITE}`,
    params: workflowRunParamsSchema,
    body: workflowRepetitionSchema,
    responses: { 200: workflowRunSchema },
    errors: [409],
    versioned: true,
  },
  {
    method: "POST",
    path: `${WORKFLOW}/test`,
    right: "automate",
    summary: "Test a workflow",
    description: `Tells for every step what would happen if the object set the workflow off now, and changes and sends nothing. Tests the draft, or what runs when there is none, for this account. What the trigger asks for besides the object is not checked. A step that waits only tells until when. 422 workflow_incomplete with workflowFindings when something is missing, 400 when what it names cannot be used by this account. ${WRITE}`,
    params: workflowParamsSchema,
    body: workflowTestSchema,
    responses: { 200: testSchema },
    errors: [422],
  },
];
