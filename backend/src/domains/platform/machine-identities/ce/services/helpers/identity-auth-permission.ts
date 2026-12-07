import { AccessScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { Actor, TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

import { TAuthMethodAction, TFolderGrantPermissions } from "../dependencies";

const PROJECT_ACTION_BY_ORG_ACTION: Record<TAuthMethodAction, ProjectPermissionIdentityActions> = {
  [OrgPermissionIdentityActions.EditAuth]: ProjectPermissionIdentityActions.EditAuth,
  [OrgPermissionIdentityActions.RevokeAuth]: ProjectPermissionIdentityActions.RevokeAuth,
  [OrgPermissionIdentityActions.CreateToken]: ProjectPermissionIdentityActions.CreateToken,
  [OrgPermissionIdentityActions.GetToken]: ProjectPermissionIdentityActions.GetToken,
  [OrgPermissionIdentityActions.DeleteToken]: ProjectPermissionIdentityActions.DeleteToken
};

export type TIdentityAuthPermissionDeps = {
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission" | "getGrantPermissions">;
  projectPermissionService: Pick<TProjectPermissionService, "getGrantPermissions">;
  folderGrantPermissions: TFolderGrantPermissions;
  actorGrantsService: Pick<TActorGrantsService, "getActorGrants">;
};

export type TAssertIdentityAuthAccessAllowedInput = {
  identityId: string;
  identityName: string;
  orgId: string;
  projectId?: string | null;
  action: TAuthMethodAction;
  baseMessage: string;
  actor: TActorContext;
};

// Repointing an identity's auth or minting it a credential lets you log in as it, and listing its credentials shows
// what to attack. So the actor needs the action, and on the legacy privilege system must also out-rank every grant the
// target holds. The action check lives here because the legacy boundary alone passes for any target the actor covers,
// identities with no access included.
export const assertIdentityAuthAccessAllowed = async (
  {
    orgPermissionService,
    projectPermissionService,
    folderGrantPermissions,
    actorGrantsService
  }: TIdentityAuthPermissionDeps,
  { identityId, identityName, orgId, projectId, action, baseMessage, actor }: TAssertIdentityAuthAccessAllowedInput
): Promise<void> => {
  const { shouldUseNewPrivilegeSystem } = actor.org;
  const target = Actor.identity(identityId);

  if (projectId) {
    const permission = await folderGrantPermissions.getProjectPermissionWithFolderGrants({ actor, projectId });

    permission.assert({
      action: PROJECT_ACTION_BY_ORG_ACTION[action],
      subject: ProjectPermissionSub.Identity,
      fields: { identityId }
    });
    if (shouldUseNewPrivilegeSystem) return;

    const [roleGrants, grants] = await Promise.all([
      projectPermissionService.getGrantPermissions({ actor: { ...target, name: identityName }, orgId, projectId }),
      actorGrantsService.getActorGrants({ actor: target, scope: { scope: AccessScope.Project, orgId, projectId } })
    ]);
    const folderGrants = await folderGrantPermissions.getFolderGrantPermissions({ target, projectId, grants });

    permission.assertBounds({
      actions: PROJECT_ACTION_BY_ORG_ACTION[action],
      subject: ProjectPermissionSub.Identity,
      fields: { identityId },
      targets: [...roleGrants, ...folderGrants].map((grant) => ({ permission: grant })),
      message: baseMessage
    });
    return;
  }

  const permission = await orgPermissionService.getOrgPermission({ actor, orgId });

  permission.assert({ action, subject: OrgPermissionSubjects.Identity });
  if (shouldUseNewPrivilegeSystem) return;

  const roleGrants = await orgPermissionService.getGrantPermissions({
    actor: { ...target, name: identityName },
    orgId
  });
  permission.assertBounds({
    actions: action,
    subject: OrgPermissionSubjects.Identity,
    targets: roleGrants.map((grant) => ({ permission: grant })),
    message: baseMessage
  });
};
