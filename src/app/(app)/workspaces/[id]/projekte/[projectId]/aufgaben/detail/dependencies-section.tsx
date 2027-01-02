import { taskPath } from "@/lib/auth/routes";
import type { DependentTask } from "@/lib/tasks";
import type { TaskContext } from "./context";
import { DependencyList, type Dependency } from "./dependency-list";
import { readTaskLinks } from "./task-links";

export async function DependenciesSection({
  actor,
  workspaceId,
  projectId,
  task,
  canEdit,
}: TaskContext) {
  const { blocked, blockedBy, blocks, hiddenDependencies: hidden } = task;
  if (
    !canEdit &&
    !blocked &&
    blockedBy.length + blocks.length === 0 &&
    hidden.blockedBy + hidden.blocks === 0
  ) {
    return null;
  }
  const links = await readTaskLinks(actor, projectId, task);
  const entries = (
    tasks: DependentTask[],
    removable: (editable: boolean) => boolean,
  ): Dependency[] =>
    tasks.map((other) => {
      const link = links.find(({ id }) => id === other.id);
      return {
        ...other,
        href: link?.projectId
          ? taskPath(workspaceId, link.projectId, other.id)
          : null,
        removable: canEdit && removable(link?.editable ?? false),
      };
    });
  return (
    <DependencyList
      target={{ workspaceId, projectId, taskId: task.id }}
      blocked={blocked}
      // Waiting is a matter of this task, blocking one of the other.
      blockedBy={entries(blockedBy, () => true)}
      blocks={entries(blocks, (editable) => editable)}
      hidden={hidden}
      canEdit={canEdit}
    />
  );
}
