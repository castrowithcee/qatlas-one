import { workflowRunParamsSchema } from "@/lib/api/endpoints/workflows";
import { parseInput } from "@/lib/api/input";
import { apiRoute } from "@/lib/api/route";
import { getWorkflowRun } from "@/lib/workflows/runs";
import { explained, throwWorkflowRefusal } from "../../../answer";
import { findWorkflow } from "../../../find";

export const dynamic = "force-dynamic";

export const GET = apiRoute({ access: "any" }, async (context) => {
  const { runId } = parseInput(
    workflowRunParamsSchema,
    context.params,
    "parameter",
  );
  const { id, place } = await findWorkflow(context);
  const result = await getWorkflowRun(context.auth.actor, place, id, runId);
  if (result.status !== "ok") return throwWorkflowRefusal(result);
  const [run] = await explained([result.run]);
  return Response.json({ ...run, failures: await explained(result.failures) });
});
