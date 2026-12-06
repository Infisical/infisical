import { MongoAbility, subject } from "@casl/ability";

import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { SearchIdentitiesScope } from "../dependencies";

export type TProjectReadAccess = {
  projectPermissions: Map<string, MongoAbility<ProjectPermissionSet>>;
  // Projects whose Read(Identity) rules carry conditions; only their rows need the per-row check.
  conditionalProjectIds: Set<string>;
};

// Org rows pass: org-level Identity rules take no conditions. Project rows in a project without conditional rules pass
// too, as the broad check that admitted the project already covers them.
export const filterByIdentityPermission = <
  TRow extends { identityId: string; scope: SearchIdentitiesScope; projectId?: string | null }
>(
  rows: TRow[],
  { projectPermissions, conditionalProjectIds }: TProjectReadAccess
): TRow[] =>
  rows.filter((row) => {
    if (row.scope !== SearchIdentitiesScope.ProjectScope) return true;
    if (!row.projectId) return false;
    if (!conditionalProjectIds.has(row.projectId)) return true;
    const permission = projectPermissions.get(row.projectId);
    if (!permission) return false;
    return permission.can(
      ProjectPermissionIdentityActions.Read,
      subject(ProjectPermissionSub.Identity, { identityId: row.identityId })
    );
  });
