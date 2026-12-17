import { ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import { TSecretAccessApprovalRequestServiceFactory } from "@app/ee/services/access-approval-request/access-approval-request-service";
import { TSecretAccessApprovalGlobalResource } from "@app/services/approval-policy/secret-access/secret-access-policy-factory";
import { DelegatedApprovalSupportedPolicyType } from "@app/services/delegated-approval/delegated-approval-maps";

import {
  TDelegatedApprovalDecisionApprovalType,
  TDelegatedApprovalDecisionNotifier
} from "./delegated-approval-decision-types";

type TDelegatedApprovalDecisionMapsFactoryDep = {
  secretAccessApprovalGlobalResource: Pick<TSecretAccessApprovalGlobalResource, "prepareGrant" | "afterGrantIssued">;
  secretAccessApprovalRequestService: Pick<TSecretAccessApprovalRequestServiceFactory, "notifyDelegatedDecision">;
};

export const delegatedApprovalDecisionMapsFactory = ({
  secretAccessApprovalGlobalResource,
  secretAccessApprovalRequestService
}: TDelegatedApprovalDecisionMapsFactoryDep) => {
  const approvalResources = {
    [ApprovalPolicyType.SecretAccess]: secretAccessApprovalGlobalResource
  } satisfies Record<DelegatedApprovalSupportedPolicyType, TDelegatedApprovalDecisionApprovalType>;

  const decisionNotifiers = {
    [ApprovalPolicyType.SecretAccess]: ({ approvalRequestId }) =>
      secretAccessApprovalRequestService.notifyDelegatedDecision({ requestId: approvalRequestId })
  } satisfies Record<DelegatedApprovalSupportedPolicyType, TDelegatedApprovalDecisionNotifier>;

  return { approvalResources, decisionNotifiers };
};
