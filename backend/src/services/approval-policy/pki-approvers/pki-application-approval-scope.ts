import {
  ApplicationApprovalPolicyPermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { ApprovalPolicyScope, PolicyManagementAction, TApprovalScope } from "@app/domains/platform/approvals/ce/module";
import {
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionApprovalRequestGrantActions
} from "@app/domains/platform/projects/ce/module";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";

type TPkiApplicationApprovalScopeDep = {
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  applicationPermissionService: Pick<TApplicationPermissionService, "getApplicationPermission">;
};

const APPLICATION_POLICY_ACTIONS: Record<PolicyManagementAction, ApplicationApprovalPolicyPermissionActions> = {
  [PolicyManagementAction.Read]: ApplicationApprovalPolicyPermissionActions.Read,
  [PolicyManagementAction.Create]: ApplicationApprovalPolicyPermissionActions.Create,
  [PolicyManagementAction.Edit]: ApplicationApprovalPolicyPermissionActions.Edit,
  [PolicyManagementAction.Delete]: ApplicationApprovalPolicyPermissionActions.Delete
};

export const pkiApplicationApprovalScopeFactory = ({
  pkiApplicationDAL,
  applicationPermissionService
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
  }
});
