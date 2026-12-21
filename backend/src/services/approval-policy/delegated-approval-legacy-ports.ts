import type { TDelegatedApprovalLegacyPorts } from "@app/domains/platform/approvals/ce/module";
import { ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import { TSecretAccessApprovalRequestServiceFactory } from "@app/ee/services/access-approval-request/access-approval-request-service";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

// Declared exception: delegated approval's needs from secret access requests and the legacy audit log writer live
// here until those move into domains. Approvals reaches them only through these ports.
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
