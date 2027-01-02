import { cache } from "react";
import type { Actor } from "@/lib/auth/actor";
import { getTaskLinks, type Task } from "@/lib/tasks";

/** Where the tasks around an open task can be opened and changed, read once for all its sections. */
export const readTaskLinks = cache(
  (actor: Actor, projectId: string, task: Task) =>
    getTaskLinks(
      actor,
      projectId,
      [
        ...(task.parent ? [task.parent] : []),
        ...task.subtasks,
        ...task.blockedBy,
        ...task.blocks,
      ].map(({ id }) => id),
    ),
);
