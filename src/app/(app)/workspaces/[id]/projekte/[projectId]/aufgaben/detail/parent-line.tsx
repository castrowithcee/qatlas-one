import { taskPath } from "@/lib/auth/routes";
import { ParentHint } from "../subtask-info";
import type { TaskContext } from "./context";
import { readTaskLinks } from "./task-links";

/** The way back from a subtask, above its title. */
export async function ParentLine({
  actor,
  workspaceId,
  projectId,
  task,
}: TaskContext) {
  const { parent, hiddenParent } = task;
  if (!parent && !hiddenParent) return null;
  const link =
    parent &&
    (await readTaskLinks(actor, projectId, task)).find(
      ({ id }) => id === parent.id,
    );
  return (
    <ParentHint
      parent={parent}
      hidden={hiddenParent}
      href={
        link?.projectId ? taskPath(workspaceId, link.projectId, link.id) : null
      }
    />
  );
}
