import type { TDelegatedApprovalLegacyPorts } from "@app/domains/platform/approvals/ce/module";
import { TSecretAccessApprovalRequestServiceFactory } from "@app/ee/services/access-approval-request/access-approval-request-service";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

import { ApprovalPolicyType } from "./approval-policy-enums";
import { buildSecretAccessDispatchDetails } from "./secret-access/secret-access-delegated-dispatch";

// Declared exception: what delegated approval needs from secret access requests and the legacy
// audit log writer stays here until they move into domains, and reaches Approvals only through these ports.
export const buildDelegatedApprovalLegacyPorts = ({
  auditLogService,
  secretAccessApprovalRequestService
}: {
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  secretAccessApprovalRequestService: Pick<TSecretAccessApprovalRequestServiceFactory, "notifyDelegatedDecision">;
}): TDelegatedApprovalLegacyPorts => ({
  dispatchDetailsBuilders: {
    [ApprovalPolicyType.SecretAccess]: buildSecretAccessDispatchDetails
  },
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
