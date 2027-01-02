/** What the browser and the server share. */

import type { Color, StatusCategory, StatusMark } from "@/lib/catalogs/rules";
import type { Priority, TaskDate } from "@/lib/tasks/rules";

export type PersonCard = {
  kind: "person";
  id: string;
  name: string;
  /** An agent of the workspace, which has an owner instead of a role, groups and an address. */
  agent: boolean;
  owner: string | null;
  /** Null for an own role that the viewer may not see. */
  role: string | null;
  external: boolean;
  groups: string[];
  email: string | null;
  /** Whether the viewer can write a direct message. */
  canWrite: boolean;
};

export type TaskCard = {
  kind: "task";
  id: string;
  workspaceId: string;
  /** A project of the task that the viewer sees, null for one that only a share shows. */
  project: { id: string; name: string } | null;
  shortId: string | null;
  title: string;
  status: {
    name: string;
    category: StatusCategory;
    mark: StatusMark;
    color?: Color;
  } | null;
  assignee: string | null;
  deadline: TaskDate | null;
  priority: Priority;
  /** The first lines of the description as plain text. */
  excerpt: string;
};
