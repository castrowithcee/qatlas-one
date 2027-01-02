import {
  workflowRepetitionSchema,
  workflowRunParamsSchema,
} from "@/lib/api/endpoints/workflows";
import { parseBody, parseInput, requestedVersion } from "@/lib/api/input";
import { apiRoute } from "@/lib/api/route";
import { repeatWorkflowRun } from "@/lib/workflows/runs";
import { explained, throwWorkflowRefusal } from "../../../../answer";
import { findWorkflow } from "../../../../find";

export const dynamic = "force-dynamic";

export const POST = apiRoute({ access: "any" }, async (context) => {
  const { request, auth, params } = context;
  const { runId } = parseInput(workflowRunParamsSchema, params, "parameter");
  const { version } = await parseBody(workflowRepetitionSchema, request);
  const { id, place } = await findWorkflow(context);
  const result = await repeatWorkflowRun(
    auth.actor,
    place,
    id,
    runId,
    requestedVersion(request, version),
  );
  if (result.status !== "repeated") return throwWorkflowRefusal(result);
  return Response.json((await explained([result.run]))[0]);
});
