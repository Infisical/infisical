import { ResourceType } from "@app/db/schemas";
import { RESOURCE_SCOPE } from "@app/db/schemas/models";
import {
  ApplicationApprovalPolicyPermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import {
  ApprovalPolicyScope,
  ApproverType,
  PolicyManagementAction,
  TApprovalScope
} from "@app/domains/platform/approvals/ce/module";
import {
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionApprovalRequestGrantActions
} from "@app/domains/platform/projects/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";

type TPkiApplicationApprovalScopeDep = {
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  applicationPermissionService: Pick<TApplicationPermissionService, "getApplicationPermission">;
  membershipDAL: Pick<TMembershipDALFactory, "find">;
};

const APPLICATION_POLICY_ACTIONS: Record<PolicyManagementAction, ApplicationApprovalPolicyPermissionActions> = {
  [PolicyManagementAction.Read]: ApplicationApprovalPolicyPermissionActions.Read,
  [PolicyManagementAction.Create]: ApplicationApprovalPolicyPermissionActions.Create,
  [PolicyManagementAction.Edit]: ApplicationApprovalPolicyPermissionActions.Edit,
  [PolicyManagementAction.Delete]: ApplicationApprovalPolicyPermissionActions.Delete
};

export const pkiApplicationApprovalScopeFactory = ({
  pkiApplicationDAL,
  applicationPermissionService,
  membershipDAL
}: TPkiApplicationApprovalScopeDep): TApprovalScope => ({
  scopeType: ApprovalPolicyScope.PkiApplication,

  resolveProjectId: async (scopeId) => {
    const app = await pkiApplicationDAL.findById(scopeId);
    if (!app) {
      throw new EntityNotFoundError({ message: `Application ${scopeId} not found` });
    }
    return app.projectId;
  },

  assertCanManagePolicies: async ({ projectId, scopeId, actor, action }) => {
    const permission = await applicationPermissionService.getApplicationPermission({
      actor,
      projectId,
      applicationId: scopeId
    });
    permission.assert({
      action: APPLICATION_POLICY_ACTIONS[action],
      subject: ApplicationPermissionSub.ApprovalPolicies
    });
  },

  canReadRequests: async ({ projectId, scopeId, actor }) => {
    const permission = await applicationPermissionService.getApplicationPermission({
      actor,
      projectId,
      applicationId: scopeId
    });
    return permission.can({
      action: ProjectPermissionApprovalRequestActions.Read,
      subject: ApplicationPermissionSub.ApprovalRequests
    });
  },

  canReadGrants: async ({ projectId, scopeId, actor }) => {
    const permission = await applicationPermissionService.getApplicationPermission({
      actor,
      projectId,
      applicationId: scopeId
    });
    return permission.can({
      action: ProjectPermissionApprovalRequestGrantActions.Read,
      subject: ApplicationPermissionSub.ApprovalRequestGrants
    });
  },

  assertCanRevokeGrants: async ({ projectId, scopeId, actor }) => {
    const permission = await applicationPermissionService.getApplicationPermission({
      actor,
      projectId,
      applicationId: scopeId
    });
    permission.assert({
      action: ProjectPermissionApprovalRequestGrantActions.Revoke,
      subject: ApplicationPermissionSub.ApprovalRequestGrants
    });
  },

  verifyApprovers: async ({ projectId, scopeId, approvers }) => {
    const userIds = [...new Set(approvers.filter((a) => a.type === ApproverType.User).map((a) => a.id))];
    const groupIds = [...new Set(approvers.filter((a) => a.type === ApproverType.Group).map((a) => a.id))];
    if (userIds.length === 0 && groupIds.length === 0) return;

    const memberships = await membershipDAL.find({
      scope: RESOURCE_SCOPE,
      scopeProjectId: projectId,
      scopeResourceType: ResourceType.CertificateApplication,
      scopeResourceId: scopeId
    });

    const memberUserIds = new Set(memberships.map((m) => m.actorUserId).filter((id): id is string => Boolean(id)));
    const memberGroupIds = new Set(memberships.map((m) => m.actorGroupId).filter((id): id is string => Boolean(id)));

    const usersNotInApp = userIds.filter((id) => !memberUserIds.has(id));
    const groupsNotInApp = groupIds.filter((id) => !memberGroupIds.has(id));

    if (usersNotInApp.length > 0 || groupsNotInApp.length > 0) {
      const parts: string[] = [];
      if (usersNotInApp.length > 0) parts.push(`users: ${usersNotInApp.join(", ")}`);
      if (groupsNotInApp.length > 0) parts.push(`groups: ${groupsNotInApp.join(", ")}`);
      throw new BadRequestError({
        message: `Approvers must be members of the Application. Not in Application — ${parts.join("; ")}`
      });
    }
  }
});
