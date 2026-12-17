import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import type { TApprovalReads, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { EventResultStatus } from "@app/domains/platform/events/ce/module";
import type { TApprovalGrantIssuer } from "@app/ee/services/access-approval-request/access-approval-request-types";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TApprovalRequestDALFactory } from "@app/services/approval-policy/approval-request-dal";
import { DelegatedApprovalSupportedPolicyType } from "@app/services/delegated-approval/delegated-approval-maps";
import { TDelegatedApprovalPolicyDALFactory } from "@app/services/delegated-approval/delegated-approval-policy-dal";
import { TDelegatedApprovalRequestDALFactory } from "@app/services/delegated-approval/delegated-approval-request-dal";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";

import { DelegatedApprovalDecision, DelegatedApprovalDecisionOutcome } from "./delegated-approval-decision-enums";

export type TDelegatedApprovalReadDecisionInput = {
  delegatedRequestId: string;
  approvalRequestId: string;
  providerRequestId: string;
};

export type TDelegatedApprovalDecisionReadResult =
  | { status: "pending"; reason: string }
  | {
      status: "decided";
      decision: DelegatedApprovalDecision;
      approvalRequestId: string | null;
      permissions: string[];
      approvedBy: string[];
      decidedAt: string | null;
      notes: string | null;
    };

export type TDecidedDelegatedApprovalReadResult = Extract<TDelegatedApprovalDecisionReadResult, { status: "decided" }>;

export type TDelegatedApprovalDecisionNotification = {
  approvalRequestId: string;
  decision: DelegatedApprovalDecision;
};

export type TDelegatedApprovalDecisionNotifier = (
  notification: TDelegatedApprovalDecisionNotification
) => Promise<void>;

export type TDelegatedApprovalDecisionAuditMetadata = {
  outcome: DelegatedApprovalDecisionOutcome;
  reason?: string;
  decided?: TDecidedDelegatedApprovalReadResult;
};

export type TDelegatedApprovalDecisionApprovalType = Pick<TApprovalType, "prepareGrant" | "afterGrantIssued">;

export type TDelegatedApprovalDecisionServiceFactoryDep = {
  delegatedApprovalRequestDAL: Pick<
    TDelegatedApprovalRequestDALFactory,
    "findById" | "primaryNode" | "updateWithDetails"
  >;
  delegatedApprovalPolicyDAL: Pick<TDelegatedApprovalPolicyDALFactory, "findOne">;
  approvalReads: Pick<TApprovalReads, "findPolicy">;
  approvalGrantIssuer: TApprovalGrantIssuer;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "findById" | "findByIdForUpdate" | "updateById" | "transaction">;
  connectionAccessService: Pick<TConnectionAccessService, "revealMany">;
  membershipDAL: Pick<TMembershipDALFactory, "isUserProjectMember">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  approvalResources: Record<DelegatedApprovalSupportedPolicyType, TDelegatedApprovalDecisionApprovalType>;
  decisionNotifiers: Record<DelegatedApprovalSupportedPolicyType, TDelegatedApprovalDecisionNotifier>;
};

export type TDelegatedApprovalDecisionContext = {
  delegatedRequestId: string;
  providerRequestId: string;
  providerRecordNumber?: string;
  policyName?: string;
  permissions?: string[];
  approvalRequest: { id: string; organizationId: string; projectId: string; policyId?: string | null };
  delegatedApprovalType: string;
};

export type TApplyDelegatedApprovalDecisionDTO = {
  delegatedRequestId: string;
  externalId: string;
  isFinalAttempt: boolean;
};

export type TApplyDelegatedApprovalDecisionResult = {
  status: EventResultStatus;
  error?: string;
};

export type TDelegatedApprovalFinalizeOutcome =
  | { kind: "applied" }
  | { kind: "late"; reason: string }
  | { kind: "gone" }
  | { kind: "raced" };
