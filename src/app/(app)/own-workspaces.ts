import { headers } from "next/headers";
import { cache } from "react";
import { remaining, type DeletedPlace } from "@/app/_ui/deleted-workspaces";
import { personalOwner } from "@/app/_ui/personal-text";
import { listGrantedApps } from "@/lib/apps";
import { getSessionActor } from "@/lib/auth/access";
import { pageReader } from "@/lib/auth/page-reader";
import {
  getWorkspaceBases,
  listOwnBases,
  type WorkspaceBase,
} from "@/lib/bases";
import {
  heldWorkspacePermissions,
  type WorkspacePermission,
} from "@/lib/permissions";
import { listPersonal } from "@/lib/personal";
import { getWorkspaceProjects, listOwnProjects } from "@/lib/projects";
import { listSharedWithMe, readPublicMarks } from "@/lib/shares";
import { seesTemplates } from "@/lib/templates";
import { getWorkspaceTeamspaces } from "@/lib/teamspaces";
import { listDeletedWorkspaces, listOwnWorkspaces } from "@/lib/workspaces";

// Shared by the layout and the page of one request, so that nothing is read twice.

export const currentActor = cache(async () => getSessionActor(await headers()));

/** The same for everything that a page reads, see pageReader. */
export const currentReader = async () => {
  const actor = await currentActor();
  return actor && pageReader(actor);
};

const listedWorkspaces = cache(async () => {
  const actor = await currentReader();
  return actor ? listOwnWorkspaces(actor) : [];
});

/** Its name and whether the account manages its members. Null without a membership. */
export const ownWorkspace = async (workspaceId: string) =>
  (await listedWorkspaces()).find(({ id }) => id === workspaceId) ?? null;

export const workspaceProjects = cache(async (workspaceId: string) => {
  const actor = await currentReader();
  return actor && getWorkspaceProjects(actor, workspaceId);
});

/** The projects in personal areas, which workspaceProjects leaves out. */
export const ownProjects = cache(async (workspaceId: string) => {
  const actor = await currentReader();
  return actor && listOwnProjects(actor, workspaceId);
});

export const workspaceTeamspaces = cache(async (workspaceId: string) => {
  const actor = await currentReader();
  return (
    actor && getWorkspaceTeamspaces(actor, workspaceId, { archived: false })
  );
});

export const workspaceBases = cache(async (workspaceId: string) => {
  const actor = await currentReader();
  return (
    actor &&
    getWorkspaceBases(actor, workspaceId, { archived: false, counts: false })
  );
});

/** The bases in personal areas, which workspaceBases leaves out. */
export const ownBases = cache(async (workspaceId: string) => {
  const actor = await currentReader();
  return actor && listOwnBases(actor, workspaceId, { counts: false });
});

const navBase = ({
  id,
  name,
  canEdit,
  version,
  canManage,
  tables,
}: Omit<WorkspaceBase, "groups">) => ({
  id,
  name,
  canEdit,
  version,
  canManage,
  tables,
});

export const deletedWorkspaces = cache(async (): Promise<DeletedPlace[]> => {
  const actor = await currentReader();
  if (!actor) return [];
  const now = Date.now();
  return (await listDeletedWorkspaces(actor)).map(
    ({ id, name, restorableUntil }) => ({
      id,
      name,
      left: remaining(restorableUntil, now),
    }),
  );
});

const FRAME_PERMISSIONS: WorkspacePermission[] = [
  "workspace_settings.manage",
  "workspace_catalog.manage",
  "groups.manage",
  "roles.manage",
  "usage.view",
  "audit.view",
  "places.manage",
  "personal.inspect",
];

export const ownWorkspaces = cache(async () => {
  const workspaces = await listedWorkspaces();
  const actor = await currentReader();
  const all = await Promise.all(
    workspaces.map(async (workspace) => {
      const [
        data,
        knowledge,
        bases,
        personal,
        shared,
        apps,
        held,
        usesTemplates,
        inPersonal,
        personalBases,
        publicMarks,
      ] = await Promise.all([
        workspaceProjects(workspace.id),
        workspaceTeamspaces(workspace.id),
        workspaceBases(workspace.id),
        actor && listPersonal(actor, workspace.id),
        actor &&
          listSharedWithMe(actor, workspace.id, { limit: 1, after: null }),
        actor &&
          listGrantedApps(actor, workspace.id, { limit: 1, after: null }),
        actor &&
          heldWorkspacePermissions(actor, workspace.id, FRAME_PERMISSIONS),
        actor ? seesTemplates(actor, workspace.id) : false,
        ownProjects(workspace.id),
        ownBases(workspace.id),
        actor && readPublicMarks(actor, workspace.id),
      ]);
      // Null: the membership ended between the two reads.
      if (!data) return [];
      const may = (permission: WorkspacePermission) =>
        !!held?.includes(permission);
      const basesInAreas = [
        ...(personalBases?.own ?? []),
        ...(personalBases?.shared ?? []),
      ];
      const personalPlaces = [
        ...(inPersonal?.own ?? []),
        ...(inPersonal?.shared ?? []),
        ...basesInAreas,
      ].map(({ id }) => id);
      return [
        {
          ...workspace,
          canCreate: data.canCreate,
          canCreateTeamspace: knowledge?.canCreate ?? false,
          canCreateBase: bases?.canCreate ?? false,
          canManageSettings: may("workspace_settings.manage"),
          canManageCatalogs: may("workspace_catalog.manage"),
          canManageGroups: may("groups.manage"),
          canManageRoles: may("roles.manage"),
          canViewUsage: may("usage.view"),
          canViewAudit: may("audit.view"),
          canRename: may("places.manage"),
          canInspect: may("personal.inspect"),
          seesTemplates: usesTemplates,
          hasPersonal:
            (!!personal && (personal.canOpen || personal.areas.length > 0)) ||
            personalPlaces.length > 0,
          personalPlaces,
          publicMarks: publicMarks ?? { teamspaces: [], pages: [] },
          shortIdProjects: [
            ...data.projects,
            ...(inPersonal?.own ?? []),
            ...(inPersonal?.shared ?? []),
          ].map(({ code, hidesShortIds }) => ({ code, hidesShortIds })),
          ownPlaces: [
            ...(personal?.areas.filter(({ own }) => own) ?? []),
            ...(inPersonal?.own ?? []),
            ...(personalBases?.own ?? []),
          ].map(({ id }) => id),
          hasShared: !!shared?.items.length || !!apps?.items.length,
          // Only what the browser needs; the frame hands this to a client component.
          projects: data.projects.map(
            ({ id, name, archived, version, canEdit, canManage }) => ({
              id,
              name,
              archived,
              version,
              canEdit,
              canManage,
            }),
          ),
          teamspaces: (knowledge?.teamspaces ?? []).map(
            ({ id, name, canEdit, version, canManage }) => ({
              id,
              name,
              canEdit,
              version,
              canManage,
            }),
          ),
          bases: [
            ...(bases?.bases ?? []).map(navBase),
            ...basesInAreas
              .filter(({ archived }) => !archived)
              .map((base) => ({
                ...navBase(base),
                personal: personalOwner(base, actor),
              })),
          ],
        },
      ];
    }),
  );
  return all.flat();
});
