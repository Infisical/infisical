import { TDbClient } from "@app/db";
import type { TDelegatedApprovalLegacyPorts } from "@app/domains/platform/approvals/ce/module";
import { TSecretAccessApprovalRequestServiceFactory } from "@app/ee/services/access-approval-request/access-approval-request-service";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";

import { ApprovalPolicyType } from "./approval-policy-enums";
import { buildSecretAccessDispatchDetails } from "./secret-access/secret-access-delegated-dispatch";

// Declared exception: what delegated approval needs from secret access requests, project memberships and the legacy
// audit log writer stays here until they move into domains, and reaches Approvals only through these ports.
export const buildDelegatedApprovalLegacyPorts = ({
  db,
  membershipDAL,
  auditLogService,
  secretAccessApprovalRequestService
}: {
  db: TDbClient;
  membershipDAL: Pick<TMembershipDALFactory, "isUserProjectMember">;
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
  isUserProjectMember: (input) => membershipDAL.isUserProjectMember(input, db.primaryNode()),
  recordPlatformAuditLog: ({ orgId, projectId, event }) =>
    auditLogService.createAuditLog({
      actor: { type: ActorType.PLATFORM, metadata: {} },
      orgId,
      projectId,
      event
    })
});
