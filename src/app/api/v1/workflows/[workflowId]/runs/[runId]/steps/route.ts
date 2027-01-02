import {
  WORKFLOW_RUN_STEP_FIELDS,
  workflowRunParamsSchema,
  workflowRunStepCursorSchema,
  workflowRunStepListQuerySchema,
} from "@/lib/api/endpoints/workflows";
import { parseInput } from "@/lib/api/input";
import {
  decodeCursor,
  encodeCursor,
  listResponse,
  parseQuery,
  project,
  selectFields,
} from "@/lib/api/query";
import { apiRoute } from "@/lib/api/route";
import { listWorkflowRunSteps } from "@/lib/workflows/runs";
import { explained, throwWorkflowRefusal } from "../../../../answer";
import { findWorkflow } from "../../../../find";

export const dynamic = "force-dynamic";

export const GET = apiRoute({ access: "any" }, async (context) => {
  const { request, auth, params } = context;
  const { runId } = parseInput(workflowRunParamsSchema, params, "parameter");
  const { limit, cursor, fields } = parseQuery(
    workflowRunStepListQuerySchema,
    new URL(request.url),
  );
  const { id, place } = await findWorkflow(context);
  const page = await listWorkflowRunSteps(auth.actor, place, id, runId, {
    limit,
    after: cursor ? decodeCursor(cursor, workflowRunStepCursorSchema) : null,
  });
  if (page.status !== "ok") return throwWorkflowRefusal(page);
  const selected = selectFields(fields, WORKFLOW_RUN_STEP_FIELDS);
  return listResponse(
    request,
    (await explained(page.items)).map((item) => project(item, selected)),
    page.next && encodeCursor(page.next),
  );
});
