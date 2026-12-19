import { UnrecoverableError } from "bullmq";

import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { APP_CONNECTION_NAME_MAP, AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { DelegatedApprovalPolicy } from "../../models/delegated-approval-policy";
import { DelegatedApprovalPolicyType } from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalRequestStatus } from "../../models/enums";
import {
  TApprovalsStores,
  TDelegatedApprovalDispatchDetailsBuilder,
  TDelegatedApprovalProvider,
  TDelegatedApprovalProviders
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
// Locks the approval request first, the order every writer of both rows uses, and closes it only when the delegated
// row took the transition.
export const closeDelegatedApprovalRequest = (
  transactionRunner: TTransactionRunner<TApprovalsStores>,
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">,
  {
    id,
    requestId,
    transition,
    closeAs = ApprovalRequestStatus.Cancelled
  }: {
    id: string;
    requestId: string;
    transition: DelegatedRequestTransition;
    closeAs?: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired;
  }
) =>
  transactionRunner.run(async ({ stores, tx }) => {
    const lifecycle = approvalLifecycleService.within(tx);
    await lifecycle.lockRequest(requestId);
    const applied = await stores.delegatedApprovalRequestStore.apply(id, transition);
    if (applied) await lifecycle.closePendingRequest(requestId, closeAs);
    return Boolean(applied);
  });

export const failDelegatedApprovalRequest = (
  transactionRunner: TTransactionRunner<TApprovalsStores>,
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">,
  {
    reason,
    ...target
  }: {
    id: string;
    requestId: string;
    reason: string;
    closeAs?: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired;
  }
) =>
  closeDelegatedApprovalRequest(transactionRunner, approvalLifecycleService, {
    ...target,
    transition: DelegatedRequestTransition.fail(reason)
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
