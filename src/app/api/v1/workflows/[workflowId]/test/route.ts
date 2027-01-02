import { workflowTestSchema } from "@/lib/api/endpoints/workflows";
import { parseBody } from "@/lib/api/input";
import { apiRoute } from "@/lib/api/route";
import { testWorkflow } from "@/lib/workflows/test-run";
import { explained, throwWorkflowRefusal } from "../../answer";
import { findWorkflow } from "../../find";

export const dynamic = "force-dynamic";

export const POST = apiRoute({ access: "any" }, async (context) => {
  const { object } = await parseBody(workflowTestSchema, context.request);
  const { id, place } = await findWorkflow(context);
  const result = await testWorkflow(context.auth.actor, place, id, object);
  if (result.status !== "tested") return throwWorkflowRefusal(result);
  const { outcome, reason, stop, source, steps } = result;
  const [told] = await explained([{ outcome, reason }]);
  return Response.json({
    ...told,
    stopReason: stop,
    source,
    steps: await explained(steps),
  });
});
