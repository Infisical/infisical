import { ProjectMembershipRole } from "@app/db/schemas/models";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ApprovalPolicyScope, PolicyManagementAction, TApprovalScope } from "@app/domains/platform/approvals/ce/module";
import {
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionApprovalRequestGrantActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

// A signer's policy and requests answer to the project's permissions, not to roles on the signer.
export const signerApprovalScopeFactory = ({
  projectPermissionService
}: {
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
}): TApprovalScope => ({
  scopeType: ApprovalPolicyScope.Signer,

  // Signer policies are created with their signer, never through the shared approval endpoints.
  resolveProjectId: async () => {
    throw new RuleViolationError({ message: `Unsupported scope: ${ApprovalPolicyScope.Signer}` });
  },

  // The policy is what gates the signer's signing, so deleting it here would leave the signer without one.
  assertCanManagePolicies: async ({ projectId, actor, action }) => {
    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new PermissionDeniedError({ message: "User has insufficient privileges" });
    }
    if (action === PolicyManagementAction.Delete) {
      throw new RuleViolationError({
        message:
          "This approval policy belongs to a code signing signer and is removed with it. Delete the signer instead, or change its approvals from the signer."
      });
    }
  },

  canReadRequests: async ({ projectId, actor }) => {
    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
    return permission.can({
      action: ProjectPermissionApprovalRequestActions.Read,
      subject: ProjectPermissionSub.ApprovalRequests
    });
  },

  canReadGrants: async ({ projectId, actor }) => {
    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
    return permission.can({
      action: ProjectPermissionApprovalRequestGrantActions.Read,
      subject: ProjectPermissionSub.ApprovalRequestGrants
    });
  }
});
