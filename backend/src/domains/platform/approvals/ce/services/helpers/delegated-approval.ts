import { UnrecoverableError } from "bullmq";

import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { APP_CONNECTION_NAME_MAP, AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { DelegatedApprovalPolicy } from "../../models/delegated-approval-policy";
import { DelegatedApprovalPolicyType } from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalPolicyType, ApprovalRequestStatus, EnforcementLevel } from "../../models/enums";
import {
  TApprovalsStores,
  TDelegatedApprovalDispatchDetailsBuilder,
  TDelegatedApprovalProvider,
  TDelegatedApprovalProviders,
  TDelegatedApprovalSupportedPolicyType
} from "../dependencies";
import type { TApprovalLifecycleService } from "../lifecycle/service";
import type { TApprovalTypeRegistry } from "../type-registry/registry";
import { TApprovalsPoolStores } from "./approval-context";

const PRIMARY: TReadOptions = { readFrom: ReadFrom.Primary };

export const DELEGATED_APPROVAL_NAME_MAP: Record<DelegatedApprovalPolicyType, string> = {
  [DelegatedApprovalPolicyType.ServiceNow]: "ServiceNow"
};

export const DELEGATED_APPROVAL_CONNECTION_MAP: Record<DelegatedApprovalPolicyType, AppConnectionProvider> = {
  [DelegatedApprovalPolicyType.ServiceNow]: AppConnectionProvider.ServiceNow
};

const DELEGATED_APPROVAL_SUPPORTED_POLICY_TYPES = [ApprovalPolicyType.SecretAccess] as const;

export const isDelegatedApprovalSupportedPolicyType = (
  policyType: string
): policyType is TDelegatedApprovalSupportedPolicyType =>
  (DELEGATED_APPROVAL_SUPPORTED_POLICY_TYPES as readonly string[]).includes(policyType);

export type TDelegatedApprovalListItem = {
  name: string;
  type: DelegatedApprovalPolicyType;
  connection: AppConnectionProvider;
};

export const listDelegatedApprovalOptions = (): TDelegatedApprovalListItem[] =>
  Object.values(DelegatedApprovalPolicyType)
    .map((type) => ({
      name: DELEGATED_APPROVAL_NAME_MAP[type],
      type,
      connection: DELEGATED_APPROVAL_CONNECTION_MAP[type]
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

export const assertDelegatedApprovalPolicyConstraints = ({
  enforcementLevel,
  approvers,
  bypassers,
  allowedSelfApprovals
}: {
  enforcementLevel: string;
  approvers?: unknown[];
  bypassers?: unknown[];
  allowedSelfApprovals: boolean;
}) => {
  if (approvers?.length) {
    throw new RuleViolationError({
      message:
        "Policies handled by a delegated approval system cannot have approvers, since the delegated approval system reviews their requests. Remove the approvers."
    });
  }
  if (enforcementLevel === EnforcementLevel.Soft) {
    throw new RuleViolationError({
      message:
        "Policies handled by a delegated approval system cannot use soft enforcement, since break glass is not available for them. Set enforcementLevel to 'hard'."
    });
  }
  if (bypassers?.length) {
    throw new RuleViolationError({
      message:
        "Policies handled by a delegated approval system cannot have bypassers, since break glass is not available for them."
    });
  }
  if (allowedSelfApprovals) {
    throw new RuleViolationError({
      message:
        "Policies handled by a delegated approval system cannot allow self approvals. Set allowedSelfApprovals to false."
    });
  }
};

export const assertPolicyTypeSupportsDelegatedApproval = (policyType: string) => {
  if (!isDelegatedApprovalSupportedPolicyType(policyType)) {
    throw new RuleViolationError({
      message:
        "Only secret access policies can be handled by a delegated approval system. Remove delegatedApproval from the request."
    });
  }
};

export enum DelegatedApprovalRequestBlocker {
  Missing = "missing",
  NotPending = "not_pending",
  Expired = "expired",
  PolicyRemoved = "policy_removed"
}

export const isApprovalRequestPastExpiry = (request: { expiresAt?: Date | string | null }) =>
  Boolean(request.expiresAt && new Date(request.expiresAt) < new Date());

// Why a request can no longer be handed to, or decided by, a delegated approval system, in the order
// the callers check it. Each caller words the refusal for its own audience.
export const getDelegatedApprovalRequestBlocker = (
  approvalRequest: { status: string; expiresAt?: Date | null } | null | undefined,
  delegatedPolicy: object | null | undefined
): DelegatedApprovalRequestBlocker | null => {
  if (!approvalRequest) return DelegatedApprovalRequestBlocker.Missing;
  if (approvalRequest.status !== ApprovalRequestStatus.Pending) return DelegatedApprovalRequestBlocker.NotPending;
  if (isApprovalRequestPastExpiry(approvalRequest)) return DelegatedApprovalRequestBlocker.Expired;
  if (!delegatedPolicy) return DelegatedApprovalRequestBlocker.PolicyRemoved;
  return null;
};

// The connection a policy names must still exist in the request's org; anything else reads as "not
// found" so one org cannot learn another org's connection ids.
export const requireDelegatedApprovalConnection = <T extends { orgId: string }>({
  rawConnection,
  delegatedPolicy,
  organizationId
}: {
  rawConnection: T | null | undefined;
  delegatedPolicy: { type: string; connectionId: string };
  organizationId: string;
}): T => {
  if (rawConnection && rawConnection.orgId === organizationId) return rawConnection;

  const connectionApp = DELEGATED_APPROVAL_CONNECTION_MAP[delegatedPolicy.type as DelegatedApprovalPolicyType];
  throw new UnrecoverableError(
    `App Connection with ID '${delegatedPolicy.connectionId}' was not found. Select a ${APP_CONNECTION_NAME_MAP[connectionApp]} Connection on the policy and create the request again.`
  );
};

// A delegated approval worker tells its failures apart by class: bullmq's UnrecoverableError means a
// retry cannot help, anything else is tried again by the outbox.
export const toDelegatedApprovalFailure = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return {
    terminal: error instanceof UnrecoverableError,
    message,
    logContext: { err: { name: (error as Error)?.name, message } }
  };
};

export const getDelegatedApprovalProvider = (
  providers: TDelegatedApprovalProviders,
  type: string
): TDelegatedApprovalProvider => {
  const provider = providers[type as DelegatedApprovalPolicyType];
  if (!provider) {
    throw new UnrecoverableError(`The delegated approval system '${type}' is not supported.`);
  }
  return provider;
};

export const getDelegatedApprovalDispatchDetailsBuilder = (
  registry: Pick<TApprovalTypeRegistry, "find">,
  policyType: string
): TDelegatedApprovalDispatchDetailsBuilder => {
  const type = registry.find(policyType);
  if (!type?.buildDelegatedDispatchDetails) {
    throw new UnrecoverableError(`Requests of type '${policyType}' cannot be sent to a delegated approval system.`);
  }
  return (request) => type.buildDelegatedDispatchDetails!(request);
};

// A delegated request that can no longer be decided closes the approval request with it, so the
// requester is not left waiting and the policy is freed for editing. Only waiting_approval rows are
// moved: a row that was already decided keeps its outcome. Pass a runner joined to the caller's
// transaction to run inside it.
export const failDelegatedApprovalRequest = (
  transactionRunner: TTransactionRunner<TApprovalsStores>,
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">,
  {
    id,
    requestId,
    reason,
    closeAs = ApprovalRequestStatus.Cancelled
  }: {
    id: string;
    requestId: string;
    reason: string;
    closeAs?: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired;
  }
) =>
  transactionRunner.run(async ({ stores, tx }) => {
    const lifecycle = approvalLifecycleService.within(tx);
    await lifecycle.lockRequest(requestId);
    const failed = await stores.delegatedApprovalRequestStore.apply(id, DelegatedRequestTransition.fail(reason));
    if (failed) await lifecycle.closePendingRequest(requestId, closeAs);
    return Boolean(failed);
  });

// The rows a worker needs to act on a delegated request, read from the primary because they were
// committed together with the event that woke the worker.
export const loadDelegatedApprovalContext = async (
  delegatedRequestId: string,
  stores: Pick<
    TApprovalsPoolStores,
    "approvalRequestStore" | "delegatedApprovalRequestStore" | "delegatedApprovalPolicyStore"
  >
) => {
  const delegatedRequest = await stores.delegatedApprovalRequestStore.findById(delegatedRequestId, PRIMARY);
  if (!delegatedRequest) return null;

  const approvalRequest =
    (await stores.approvalRequestStore.findById(delegatedRequest.requestId, PRIMARY))?.toJSON() ?? null;
  const delegatedPolicy: DelegatedApprovalPolicy | null = approvalRequest?.policyId
    ? await stores.delegatedApprovalPolicyStore.findByPolicyId(approvalRequest.policyId, PRIMARY)
    : null;

  return { delegatedRequest, approvalRequest, delegatedPolicy };
};
