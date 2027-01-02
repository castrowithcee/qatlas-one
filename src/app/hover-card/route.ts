import { getSessionActor } from "@/lib/auth/access";
import { getPersonCard, getTaskCard } from "@/lib/hover-cards";

const HEADERS = { "Cache-Control": "private, no-store" };

// A route and no server action: the browser can abort it, and it does not queue behind what the page does.
export async function GET(request: Request): Promise<Response> {
  const actor = await getSessionActor(request.headers);
  const query = new URL(request.url).searchParams;
  const id = query.get("id") ?? "";
  const workspace = query.get("workspace");
  const card =
    actor &&
    (workspace
      ? await getPersonCard(actor, workspace, id)
      : await getTaskCard(actor, id));
  return card
    ? Response.json(card, { headers: HEADERS })
    : new Response(null, { status: 404, headers: HEADERS });
}
