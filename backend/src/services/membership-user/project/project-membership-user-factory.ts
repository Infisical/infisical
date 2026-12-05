import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import {
  isCustomProjectRole,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { getConfig } from "@app/lib/config/env";
import { InternalServerError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectAccessRequestDALFactory } from "@app/services/project/project-access-request-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { SmtpTemplates, TSmtpService } from "@app/services/smtp/smtp-service";

import { TMembershipUserDALFactory } from "../membership-user-dal";
import { TProjectMembershipUserScopeFactory } from "../membership-user-types";

type TProjectMembershipUserScopeFactoryDep = {
  secretsPermissionService: TSecretsPermissionService;
  orgDAL: Pick<TOrgDALFactory, "findActorsWithActiveOrgAccess">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "find">;
  smtpService: Pick<TSmtpService, "sendMail">;
  projectAccessRequestDAL: Pick<TProjectAccessRequestDALFactory, "delete">;
};

export const newProjectMembershipUserFactory = ({
  secretsPermissionService,
  orgDAL,
  projectDAL,
  membershipUserDAL,
  smtpService,
  projectAccessRequestDAL
}: TProjectMembershipUserScopeFactoryDep): TProjectMembershipUserScopeFactory => {
  const getScopeField: TProjectMembershipUserScopeFactory["getScopeField"] = (dto) => {
    if (dto.scope === AccessScope.Project) {
      return { key: "projectId" as const, value: dto.projectId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the project factory" });
  };

  const getScopeDatabaseFields: TProjectMembershipUserScopeFactory["getScopeDatabaseFields"] = (dto) => {
    if (dto.scope === AccessScope.Project) {
      return { scopeOrgId: dto.orgId, scopeProjectId: dto.projectId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the project factory" });
  };

  const isCustomRole: TProjectMembershipUserScopeFactory["isCustomRole"] = (role) => isCustomProjectRole(role);

  // Only email users who can already sign in: accepted direct members and group-only members.
  const onCreateMembershipComplete: TProjectMembershipUserScopeFactory["onCreateMembershipComplete"] = async (
    dto,
    newMembers
  ) => {
    const scopeField = getScopeField(dto.scopeData);
    const newMemberUserIds = newMembers.map((m) => m.id);
    if (newMemberUserIds.length) {
      await projectAccessRequestDAL.delete({
        projectId: scopeField.value,
        $in: { requesterUserId: newMemberUserIds }
      });
    }

    const newMemberIds = newMembers.map((el) => el.id);
    const directOrgMemberships = await membershipUserDAL.find({
      scope: AccessScope.Organization,
      scopeOrgId: dto.actor.org.id,
      $in: {
        actorUserId: newMemberIds
      }
    });
    const withOrgAccess = await orgDAL.findActorsWithActiveOrgAccess({
      orgId: dto.actor.org.id,
      userIds: newMemberIds,
      identityIds: []
    });
    const directByUserId = new Map(directOrgMemberships.map((el) => [el.actorUserId as string, el]));
    const orgMembershipAcceptedUserIds = newMemberIds.filter((userId) => {
      const direct = directByUserId.get(userId);
      return direct ? direct.status === OrgMembershipStatus.Accepted : withOrgAccess.userIds.has(userId);
    });

    if (!orgMembershipAcceptedUserIds.length) return { signUpTokens: [] };

    const appCfg = getConfig();
    const scope = getScopeField(dto.scopeData);
    const project = await requestMemoize(requestMemoKeys.projectFindById(scope.value), () =>
      projectDAL.findById(scope.value)
    );

    const emails = newMembers
      .filter((el) => Boolean(el?.email) && orgMembershipAcceptedUserIds.includes(el.id))
      .map((el) => el?.email as string);
    if (emails.length) {
      await smtpService.sendMail({
        template: SmtpTemplates.WorkspaceInvite,
        subjectLine: "Infisical project invitation",
        recipients: emails,
        substitutions: {
          workspaceName: project.name,
          callback_url: `${appCfg.SITE_URL}/login`
        }
      });
    }
    return { signUpTokens: [] };
  };

  const onListMembershipUserGuard: TProjectMembershipUserScopeFactory["onListMembershipUserGuard"] = async (dto) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member });
  };

  const onGetMembershipUserByUserIdGuard: TProjectMembershipUserScopeFactory["onGetMembershipUserByUserIdGuard"] =
    async (dto) => {
      const scope = getScopeField(dto.scopeData);
      const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
        actor: dto.actor,
        projectId: scope.value
      });
      permission.assert({ action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member });
    };

  return {
    onCreateMembershipComplete,
    onListMembershipUserGuard,
    onGetMembershipUserByUserIdGuard,
    getScopeField,
    getScopeDatabaseFields,
    isCustomRole
  };
};
