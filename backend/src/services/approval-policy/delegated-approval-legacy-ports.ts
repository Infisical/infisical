import type { TDelegatedApprovalLegacyPorts } from "@app/domains/platform/approvals/ce/module";
import { ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import { TSecretAccessApprovalRequestServiceFactory } from "@app/ee/services/access-approval-request/access-approval-request-service";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

// Declared exception: what delegated approval needs from secret access requests and the legacy
// audit log writer stays here until they move into domains, and reaches Approvals only through these ports.
export const buildDelegatedApprovalLegacyPorts = ({
  auditLogService,
  secretAccessApprovalRequestService
}: {
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  secretAccessApprovalRequestService: Pick<TSecretAccessApprovalRequestServiceFactory, "notifyDelegatedDecision">;
}): TDelegatedApprovalLegacyPorts => ({
  decisionNotifiers: {
    [ApprovalPolicyType.SecretAccess]: ({ approvalRequestId }) =>
      secretAccessApprovalRequestService.notifyDelegatedDecision({ requestId: approvalRequestId })
  },
  recordPlatformAuditLog: ({ orgId, projectId, event }) =>
    auditLogService.createAuditLog({
      actor: { type: ActorType.PLATFORM, metadata: {} },
      orgId,
      projectId,
      event
    })
});
