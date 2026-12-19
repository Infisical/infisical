import { UnrecoverableError } from "bullmq";

import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { EventResultStatus } from "@app/domains/platform/events/ce/module";
import { logger } from "@app/lib/logger";

import { isDelegatedApprovalSupportedPolicyType } from "../../models/delegated-approval-policy";
import { isApprovalRequestPastExpiry } from "../../models/delegated-approval-request";
import { DelegatedApprovalDecision, DelegatedApprovalDecisionOutcome } from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalRequestStatus } from "../../models/enums";
import {
  TApprovalGrantView,
  TApprovalRequestView,
  TApprovalsLegacyPorts,
  TApprovalsStores,
  TApprovalType,
  TDelegatedApprovalDecisionReadResult,
  TDelegatedApprovalProviders
} from "../dependencies";
import { TApprovalsPoolStores } from "../helpers/approval-context";
import {
  DELEGATED_APPROVAL_NAME_MAP,
  failDelegatedApprovalRequest,
  getDelegatedApprovalDispatchDetailsBuilder,
  getDelegatedApprovalProvider,
  loadDelegatedApprovalContext,
  requireDelegatedApprovalConnection,
  toDelegatedApprovalFailure
} from "../helpers/delegated-approval";
import {
  DELEGATED_APPROVAL_DECISION_RETRY_HINT,
  DELEGATED_APPROVAL_DECISION_STOPPED_HINT
} from "../helpers/delegated-approval-constants";
import {
  describeDelegatedApprovalPermissions,
  haveSameDelegatedApprovalPermissions,
  normalizeDelegatedApprovalPermissions
} from "../helpers/delegated-approval-permissions";
import { lockActiveGrantWith } from "../helpers/grant-lock";
import type { TApprovalLifecycleService } from "../lifecycle/service";
import { TApprovalTypeRegistry } from "../type-registry/registry";

type TDecidedReadResult = Extract<TDelegatedApprovalDecisionReadResult, { status: "decided" }>;

type TDecisionContext = {
  delegatedRequestId: string;
  providerRequestId: string;
  providerRecordNumber?: string;
  policyName?: string;
  permissions?: string[];
  approvalRequest: { id: string; organizationId: string; projectId: string; policyId?: string | null };
  delegatedApprovalType: string;
};

type TFinalizeOutcome = { kind: "applied" } | { kind: "late"; reason: string } | { kind: "gone" } | { kind: "raced" };

export type TApplyDelegatedApprovalDecisionInput = {
  delegatedRequestId: string;
  externalId: string;
  isFinalAttempt: boolean;
};

export type TApplyDelegatedApprovalDecisionResult = {
  status: EventResultStatus;
  error?: string;
};

export type TDelegatedApprovalDecisionService = {
  // Reads the decision back from the delegated approval system and finalizes the request. Retry
  // means the system has not recorded a decision yet and the caller should try again later; Failed
  // means the request was closed, or the last attempt ran out and only a new callback can read it again.
  applyDecision(input: TApplyDelegatedApprovalDecisionInput): Promise<TApplyDelegatedApprovalDecisionResult>;
};

export class DelegatedApprovalDecisionService implements TDelegatedApprovalDecisionService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly approvalLifecycleService: Pick<TApprovalLifecycleService, "within">,
    private readonly connectionAccessService: Pick<TConnectionAccessService, "revealMany">,
    private readonly registry: Pick<TApprovalTypeRegistry, "find">,
    private readonly providers: TDelegatedApprovalProviders,
    private readonly membershipService: Pick<TMembershipService, "findProjectMemberIds">,
    private readonly legacyPorts: { get(): TApprovalsLegacyPorts }
  ) {}

  async applyDecision({
    delegatedRequestId,
    externalId,
    isFinalAttempt
  }: TApplyDelegatedApprovalDecisionInput): Promise<TApplyDelegatedApprovalDecisionResult> {
    const delegatedApprovalContext = await loadDelegatedApprovalContext(delegatedRequestId, this.stores);
    if (!delegatedApprovalContext) {
      logger.warn(
        `Delegated approval request no longer exists, skipping decision [delegatedRequestId=${delegatedRequestId}]`
      );
      return { status: EventResultStatus.Delivered };
    }
    const { delegatedRequest, approvalRequest, delegatedPolicy } = delegatedApprovalContext;

    if (delegatedRequest.isFinal) {
      logger.info(
        `Delegated approval request was already finalized, skipping decision [delegatedRequestId=${delegatedRequestId}] [status=${delegatedRequest.status}]`
      );
      return { status: EventResultStatus.Delivered };
    }
    if (!delegatedRequest.isWaitingApproval) {
      logger.warn(
        `Delegated approval request is not awaiting a decision, skipping [delegatedRequestId=${delegatedRequestId}] [status=${delegatedRequest.status}]`
      );
      return { status: EventResultStatus.Delivered };
    }
    if (delegatedRequest.providerRequestId !== externalId) {
      const reason = `The callback named record '${externalId}' but the request is tracked as '${delegatedRequest.providerRequestId ?? "none"}'.`;
      logger.error(
        `Delegated approval callback does not match its request [delegatedRequestId=${delegatedRequestId}] ${reason}`
      );
      return { status: EventResultStatus.Failed, error: reason };
    }

    if (!approvalRequest) {
      logger.warn(
        `Approval request no longer exists, skipping delegated decision [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${delegatedRequest.requestId}]`
      );
      return { status: EventResultStatus.Delivered };
    }

    const delegatedApprovalName =
      delegatedPolicy && Object.hasOwn(DELEGATED_APPROVAL_NAME_MAP, delegatedPolicy.type)
        ? DELEGATED_APPROVAL_NAME_MAP[delegatedPolicy.type]
        : undefined;

    const policy = approvalRequest.policyId
      ? await this.stores.approvalPolicyStore.findById(approvalRequest.policyId)
      : undefined;
    let permissions: string[] | undefined;
    if (isDelegatedApprovalSupportedPolicyType(approvalRequest.type)) {
      try {
        permissions = getDelegatedApprovalDispatchDetailsBuilder(
          this.registry,
          approvalRequest.type
        )(approvalRequest).permissions;
      } catch (error) {
        logger.warn(
          error,
          `Could not read the permissions on the access request [approvalRequestId=${approvalRequest.id}]`
        );
      }
    }

    const context: TDecisionContext = {
      delegatedRequestId,
      providerRequestId: delegatedRequest.providerRequestId,
      providerRecordNumber: delegatedRequest.details.provider?.recordNumber,
      policyName: policy?.name,
      permissions,
      approvalRequest,
      delegatedApprovalType: delegatedApprovalName ?? "the delegated approval system"
    };

    if (!approvalRequest.requesterId) {
      return this.terminal(
        context,
        "The user who created this access request was deleted, so the request was cancelled."
      );
    }

    // A direct membership or one through a group, read from the primary so a removal that just committed counts.
    const { userIds: memberIds } = await this.membershipService.findProjectMemberIds(
      { projectId: approvalRequest.projectId, userIds: [approvalRequest.requesterId], groupIds: [] },
      { readFrom: ReadFrom.Primary }
    );
    if (!memberIds.has(approvalRequest.requesterId)) {
      return this.terminal(
        context,
        "The user who created this access request is no longer a member of this project, so the request was cancelled."
      );
    }

    if (!delegatedPolicy) {
      return this.terminal(
        context,
        "The policy's delegated approver was removed before its decision could be read. Configure a delegated approver on the policy and create the request again."
      );
    }

    if (!delegatedApprovalName) {
      return this.terminal(
        context,
        `The delegated approval system '${delegatedPolicy.type}' is not supported. Create the request again.`
      );
    }

    const approvalType = isDelegatedApprovalSupportedPolicyType(approvalRequest.type)
      ? this.registry.find(approvalRequest.type)
      : undefined;

    let decided: TDecidedReadResult;
    try {
      const provider = getDelegatedApprovalProvider(this.providers, delegatedPolicy.type);
      const [rawConnection] = await this.connectionAccessService.revealMany(
        [delegatedPolicy.connectionId],
        { orgId: approvalRequest.organizationId },
        { readFrom: ReadFrom.Primary }
      );
      const connection = requireDelegatedApprovalConnection({
        rawConnection,
        delegatedPolicy,
        organizationId: approvalRequest.organizationId
      });
      const result = await provider.fetchDecision(
        { delegatedRequestId, approvalRequestId: approvalRequest.id, providerRequestId: context.providerRequestId },
        connection
      );

      if (result.status === "pending") {
        if (!isFinalAttempt) {
          logger.info(
            `Delegated approval decision not recorded yet, will check again [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequest.id}]`
          );
        }
        return await this.retryLater(delegatedRequestId, result.reason, isFinalAttempt);
      }

      if (result.approvalRequestId && result.approvalRequestId !== approvalRequest.id) {
        throw new UnrecoverableError(
          `${delegatedApprovalName} returned the record of a different request ('${result.approvalRequestId}'). Create the request again.`
        );
      }

      if (result.decision === DelegatedApprovalDecision.Approved) {
        const buildDetails = getDelegatedApprovalDispatchDetailsBuilder(this.registry, approvalRequest.type);
        const requested = normalizeDelegatedApprovalPermissions(buildDetails(approvalRequest).permissions);
        const approved = normalizeDelegatedApprovalPermissions(result.permissions);
        if (!haveSameDelegatedApprovalPermissions(requested, approved)) {
          throw new UnrecoverableError(
            `${delegatedApprovalName} approved different permissions than this request asked for. Requested: ${describeDelegatedApprovalPermissions(requested)}. Approved in ${delegatedApprovalName}: ${describeDelegatedApprovalPermissions(approved)}. The request was closed. Create the request again.`
          );
        }

        if (!approvalType?.prepareGrant) {
          throw new UnrecoverableError(
            `Requests of type '${approvalRequest.type}' cannot be granted from a decision made in ${delegatedApprovalName}.`
          );
        }
      }

      decided = result;
    } catch (error) {
      const { terminal: isTerminal, message, logContext } = toDelegatedApprovalFailure(error);
      if (isTerminal) return this.terminal(context, message);

      logger.warn(
        logContext,
        `Failed to read the delegated approval decision [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequest.id}] [isFinalAttempt=${isFinalAttempt}]`
      );
      return this.retryLater(delegatedRequestId, message, isFinalAttempt);
    }

    let finalized: TFinalizeOutcome;
    try {
      finalized = await this.finalize(context, decided, approvalType, approvalRequest);
    } catch (error) {
      if (!isFinalAttempt) throw error;

      const { message, logContext } = toDelegatedApprovalFailure(error);
      logger.error(
        logContext,
        `Failed to apply the delegated approval decision [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequest.id}]`
      );
      return this.retryLater(delegatedRequestId, message, isFinalAttempt);
    }
    if (finalized.kind === "applied" && isDelegatedApprovalSupportedPolicyType(approvalRequest.type)) {
      try {
        await this.legacyPorts.get().delegatedApproval.decisionNotifiers[approvalRequest.type]({
          approvalRequestId: approvalRequest.id,
          decision: decided.decision
        });
      } catch (error) {
        logger.error(
          error,
          `Failed to notify about the delegated approval decision [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequest.id}]`
        );
      }
    }
    return { status: EventResultStatus.Delivered };
  }

  private async audit(
    context: TDecisionContext,
    metadata: { outcome: DelegatedApprovalDecisionOutcome; reason?: string; decided?: TDecidedReadResult }
  ) {
    try {
      await this.legacyPorts.get().delegatedApproval.recordPlatformAuditLog({
        orgId: context.approvalRequest.organizationId,
        projectId: context.approvalRequest.projectId,
        event: {
          type: EventType.ACCESS_APPROVAL_REQUEST_DELEGATED_DECISION,
          metadata: {
            requestId: context.approvalRequest.id,
            policyId: context.approvalRequest.policyId ?? "",
            ...(context.policyName ? { policyName: context.policyName } : {}),
            delegatedApprovalType: context.delegatedApprovalType,
            delegatedProviderRequestId: context.providerRequestId,
            ...(context.providerRecordNumber ? { providerRecordNumber: context.providerRecordNumber } : {}),
            ...(context.permissions ? { permissions: context.permissions } : {}),
            outcome: metadata.outcome,
            ...(metadata.decided
              ? {
                  decision: metadata.decided.decision,
                  approvedBy: metadata.decided.approvedBy,
                  decidedAt: metadata.decided.decidedAt ?? undefined,
                  decisionNotes: metadata.decided.notes ?? undefined
                }
              : {}),
            ...(metadata.reason ? { reason: metadata.reason } : {})
          }
        }
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to record delegated approval decision audit log [delegatedRequestId=${context.delegatedRequestId}] [approvalRequestId=${context.approvalRequest.id}]`
      );
    }
  }

  private async retryLater(
    delegatedRequestId: string,
    reason: string,
    isFinalAttempt: boolean
  ): Promise<TApplyDelegatedApprovalDecisionResult> {
    const hint = isFinalAttempt ? DELEGATED_APPROVAL_DECISION_STOPPED_HINT : DELEGATED_APPROVAL_DECISION_RETRY_HINT;
    try {
      await this.stores.delegatedApprovalRequestStore.apply(
        delegatedRequestId,
        DelegatedRequestTransition.awaitDecision(`${reason} ${hint}`, isFinalAttempt)
      );
    } catch (error) {
      logger.error(
        error,
        `Failed to record why the delegated approval decision is still pending [delegatedRequestId=${delegatedRequestId}]`
      );
    }

    if (isFinalAttempt) {
      logger.error(
        `Delegated approval decision attempts ran out, request left waiting for a new callback [delegatedRequestId=${delegatedRequestId}] [reason=${reason}]`
      );
      return { status: EventResultStatus.Failed, error: reason };
    }
    return { status: EventResultStatus.Retry, error: reason };
  }

  private async terminal(context: TDecisionContext, reason: string): Promise<TApplyDelegatedApprovalDecisionResult> {
    try {
      await failDelegatedApprovalRequest(this.transactionRunner, this.approvalLifecycleService, {
        id: context.delegatedRequestId,
        requestId: context.approvalRequest.id,
        reason
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to record delegated approval decision failure [delegatedRequestId=${context.delegatedRequestId}]`
      );
      throw error;
    }
    await this.audit(context, { outcome: DelegatedApprovalDecisionOutcome.Failed, reason });
    logger.error(
      `Delegated approval decision failed [delegatedRequestId=${context.delegatedRequestId}] [approvalRequestId=${context.approvalRequest.id}] [reason=${reason}]`
    );
    return { status: EventResultStatus.Failed, error: reason };
  }

  private async finalize(
    context: TDecisionContext,
    decided: TDecidedReadResult,
    approvalType: Pick<TApprovalType, "prepareGrant" | "afterGrantIssued"> | undefined,
    approvalRequest: TApprovalRequestView
  ): Promise<TFinalizeOutcome> {
    const isApproved = decided.decision === DelegatedApprovalDecision.Approved;
    const grantSpec = isApproved ? await approvalType?.prepareGrant?.(approvalRequest, null) : null;

    const { outcome, grant } = await this.transactionRunner.run(
      async ({ stores, tx }): Promise<{ outcome: TFinalizeOutcome; grant: TApprovalGrantView | null }> => {
        const lifecycle = this.approvalLifecycleService.within(tx);
        const approvalRequestLocked = await lifecycle.lockRequest(context.approvalRequest.id);
        if (!approvalRequestLocked) return { outcome: { kind: "gone" }, grant: null };

        const isExpired = isApprovalRequestPastExpiry(approvalRequestLocked);
        if (approvalRequestLocked.status !== ApprovalRequestStatus.Pending || isExpired) {
          const reason = isExpired
            ? `The decision from ${context.delegatedApprovalType} arrived after the request expired in Infisical. Create the request again.`
            : `The decision from ${context.delegatedApprovalType} arrived after the request was ${approvalRequestLocked.status} in Infisical.`;
          const failed = await failDelegatedApprovalRequest(
            this.transactionRunner.within(tx),
            this.approvalLifecycleService,
            {
              id: context.delegatedRequestId,
              requestId: approvalRequestLocked.id,
              reason,
              closeAs: ApprovalRequestStatus.Expired
            }
          );
          return { outcome: failed ? { kind: "late", reason } : { kind: "raced" }, grant: null };
        }

        const finalized = await stores.delegatedApprovalRequestStore.apply(
          context.delegatedRequestId,
          DelegatedRequestTransition.decide(isApproved)
        );
        if (!finalized) return { outcome: { kind: "raced" }, grant: null };

        const { grant: issued } = await lifecycle.closeByDelegate(approvalRequestLocked.id, {
          decision: isApproved ? ApprovalRequestStatus.Approved : ApprovalRequestStatus.Rejected,
          grant: grantSpec ?? null
        });
        return { outcome: { kind: "applied" }, grant: issued };
      }
    );
    if (grant) {
      await approvalType?.afterGrantIssued?.({
        request: approvalRequest,
        grant,
        lockActiveGrant: lockActiveGrantWith(this.transactionRunner)
      });
    }

    switch (outcome.kind) {
      case "applied":
        await this.audit(context, { outcome: DelegatedApprovalDecisionOutcome.Applied, decided });
        logger.info(
          `Delegated approval decision applied [delegatedRequestId=${context.delegatedRequestId}] [approvalRequestId=${context.approvalRequest.id}] [decision=${decided.decision}]`
        );
        break;
      case "late":
        await this.audit(context, {
          outcome: DelegatedApprovalDecisionOutcome.Failed,
          reason: outcome.reason,
          decided
        });
        logger.warn(
          `Delegated approval decision arrived too late [delegatedRequestId=${context.delegatedRequestId}] [approvalRequestId=${context.approvalRequest.id}] [reason=${outcome.reason}]`
        );
        break;
      default:
        logger.info(
          `Delegated approval request was finalized while its decision was being read, skipping [delegatedRequestId=${context.delegatedRequestId}] [outcome=${outcome.kind}]`
        );
    }
    return outcome;
  }
}
