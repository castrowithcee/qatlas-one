import { LinkSection } from "@/app/_ui/link-section";
import { LINKED_TO_TASK } from "@/app/_ui/linked-data";
import type { TaskContext } from "./context";

export function LinksSection({ actor, workspaceId, task }: TaskContext) {
  return (
    <LinkSection
      actor={actor}
      workspaceId={workspaceId}
      kind="task"
      id={task.id}
      title="Verknüpfte Inhalte"
      only={LINKED_TO_TASK}
      addKinds={["page", "board"]}
    />
  );
}
