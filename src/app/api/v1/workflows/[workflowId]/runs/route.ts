import {
  WORKFLOW_RUN_CORE_FIELDS,
  workflowRunCursorSchema,
  workflowRunListQuerySchema,
} from "@/lib/api/endpoints/workflows";
import {
  decodeCursor,
  encodeCursor,
  listResponse,
  parseQuery,
  project,
  selectFields,
} from "@/lib/api/query";
import { apiRoute } from "@/lib/api/route";
import { listWorkflowRuns } from "@/lib/workflows/runs";
import { explained, throwWorkflowRefusal } from "../../answer";
import { findWorkflow } from "../../find";

export const dynamic = "force-dynamic";

export const GET = apiRoute({ access: "any" }, async (context) => {
  const { request, auth } = context;
  const { limit, cursor, fields, status } = parseQuery(
    workflowRunListQuerySchema,
    new URL(request.url),
  );
  const { id, place } = await findWorkflow(context);
  const page = await listWorkflowRuns(auth.actor, place, id, {
    limit,
    after: cursor ? decodeCursor(cursor, workflowRunCursorSchema) : null,
    state: status,
  });
  if (page.status !== "ok") return throwWorkflowRefusal(page);
  const selected = selectFields(fields, WORKFLOW_RUN_CORE_FIELDS);
  return listResponse(
    request,
    (await explained(page.items)).map((item) => project(item, selected)),
    page.next && encodeCursor(page.next),
  );
});
