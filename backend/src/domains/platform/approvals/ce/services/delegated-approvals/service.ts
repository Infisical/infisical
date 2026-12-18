import { randomUUID } from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  APP_CONNECTION_NAME_MAP,
  AppConnectionProvider,
  TConnectionAccessService
} from "@app/domains/platform/app-connections/ce/module";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { TApprovalRequestRecord } from "../../models/approval-request";
import { DelegatedApprovalPolicy, TDelegatedApprovalPolicyRecord } from "../../models/delegated-approval-policy";
import { DelegatedApprovalRequest, TDelegatedApprovalRequestRecord } from "../../models/delegated-approval-request";
import { DelegatedApprovalPolicyType } from "../../models/delegated-enums";
import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalRequestStatus } from "../../models/enums";
import { TApprovalRequestView, TApprovalsStores } from "../dependencies";
import { TApprovalsPoolStores } from "../helpers/approval-context";
import {
  assertPolicyTypeSupportsDelegatedApproval,
  DELEGATED_APPROVAL_CONNECTION_MAP,
  DELEGATED_APPROVAL_NAME_MAP,
  DelegatedApprovalRequestBlocker,
  getDelegatedApprovalRequestBlocker,
  listDelegatedApprovalOptions,
  TDelegatedApprovalListItem
} from "../helpers/delegated-approval";
import { delegatedApprovalDispatchRequested } from "../helpers/delegated-approval-events";
import type { TApprovalLifecycleService } from "../lifecycle/service";

export type TDelegatedApprovalPolicyInput = {
  type: DelegatedApprovalPolicyType;
  connectionId: string;
};

export type TCreateDelegatedApprovalPolicyInput = TDelegatedApprovalPolicyInput & { policyId: string };

export type TUpdateDelegatedApprovalPolicyInput = {
  policyId: string;
  type?: DelegatedApprovalPolicyType;
  connectionId?: string;
};

export type TCreateDelegatedApprovalRequestInput = {
  approvalRequest: Pick<TApprovalRequestView, "id" | "type">;
  delegatedPolicy: Pick<TDelegatedApprovalPolicyRecord, "type">;
};

export type TRetryDelegatedApprovalDispatchInput = {
  approvalRequest: { id: string; policyId?: string | null; status: string; expiresAt?: Date | null };
};

export type TValidateDelegatedApprovalConnectionInput = TDelegatedApprovalPolicyInput & { projectId: string };

// What a product runs inside its own transaction while it writes the approval policy or request a delegated approval
// system reviews.
export type TDelegatedApprovalTransaction = {
  findPolicy(policyId: string): Promise<TDelegatedApprovalPolicyRecord | null>;
  createPolicy(input: TCreateDelegatedApprovalPolicyInput): Promise<TDelegatedApprovalPolicyRecord>;
  updatePolicy(input: TUpdateDelegatedApprovalPolicyInput): Promise<TDelegatedApprovalPolicyRecord | null>;
  deletePolicy(policyId: string): Promise<TDelegatedApprovalPolicyRecord | null>;
  // Writes the delegated request and the event that dispatches it, so both commit with the approval request.
  createRequest(input: TCreateDelegatedApprovalRequestInput): Promise<TDelegatedApprovalRequestRecord>;
};

export type TDelegatedApprovalService = {
  within(tx: TTransaction): TDelegatedApprovalTransaction;
  listDelegatedApprovalOptions(): TDelegatedApprovalListItem[];
  validateConnection(input: TValidateDelegatedApprovalConnectionInput, actor: TActorContext): Promise<unknown>;
  assertPlanAllowsPolicyEdit(type: DelegatedApprovalPolicyType, orgId: string): Promise<void>;
  findPolicy(policyId: string): Promise<TDelegatedApprovalPolicyRecord | null>;
  findRequest(requestId: string): Promise<TDelegatedApprovalRequestRecord | null>;
  listRequests(requestIds: string[]): Promise<TDelegatedApprovalRequestRecord[]>;
  // Sends a request that failed to reach the delegated approval system again, superseding the event still in the
  // outbox. The caller checks who may resend.
  retryDispatch(input: TRetryDelegatedApprovalDispatchInput): Promise<{
    delegatedRequest: TDelegatedApprovalRequestRecord;
    delegatedPolicy: TDelegatedApprovalPolicyRecord;
  }>;
  // Cancels a pending request and closes its delegated row, so the delegated approval system's later decision is
  // refused. The caller checks who may cancel. Null when the request is gone or no longer pending.
  cancelRequest(requestId: string): Promise<TApprovalRequestRecord | null>;
};

const DELEGATED_CANCEL_ATTEMPTS = 3;

const RETRY_DISPATCH_BLOCKER_MESSAGES: Record<DelegatedApprovalRequestBlocker, string> = {
  [DelegatedApprovalRequestBlocker.Missing]: "Only pending requests can be sent again",
  [DelegatedApprovalRequestBlocker.NotPending]: "Only pending requests can be sent again",
  [DelegatedApprovalRequestBlocker.Expired]: "This request has expired. Create a new request instead.",
  [DelegatedApprovalRequestBlocker.PolicyRemoved]:
    "The policy for this request no longer uses an external approval system. Create a new request instead."
};

export class DelegatedApprovalService implements TDelegatedApprovalService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly connectionAccessService: Pick<
      TConnectionAccessService,
      "connectForProject" | "within" | "assertProviderOnPlan"
    >,
    private readonly eventEmitterService: Pick<TEventEmitterService, "within">,
    private readonly approvalLifecycleService: Pick<TApprovalLifecycleService, "within">
  ) {}

  within(tx: TTransaction): TDelegatedApprovalTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      findPolicy: (policyId) =>
        runner.run(
          async ({ stores }) => (await stores.delegatedApprovalPolicyStore.findByPolicyId(policyId))?.toJSON() ?? null
        ),
      createPolicy: ({ policyId, type, connectionId }) =>
        runner.run(async ({ stores, tx: joined }) => {
          await this.assertPolicyAccepts({ policyId, type, connectionId }, stores, joined);
          const created = await stores.delegatedApprovalPolicyStore.create(
            DelegatedApprovalPolicy.create({ policyId, type, connectionId })
          );
          return created.toJSON();
        }),
      updatePolicy: ({ policyId, type, connectionId }) =>
        runner.run(async ({ stores, tx: joined }) => {
          const existing = await stores.delegatedApprovalPolicyStore.findByPolicyId(policyId);
          if (!existing) {
            throw new EntityNotFoundError({
              message: `Approval policy with ID '${policyId}' has no delegated approver configured`
            });
          }
          if (!existing.retarget({ type, connectionId })) return existing.toJSON();

          await this.assertPolicyAccepts(
            { policyId, type: existing.type, connectionId: existing.connectionId },
            stores,
            joined
          );
          return (await stores.delegatedApprovalPolicyStore.save(existing))?.toJSON() ?? null;
        }),
      deletePolicy: (policyId) =>
        runner.run(
          async ({ stores }) => (await stores.delegatedApprovalPolicyStore.deleteByPolicyId(policyId))?.toJSON() ?? null
        ),
      createRequest: async ({ approvalRequest, delegatedPolicy }) => {
        assertPolicyTypeSupportsDelegatedApproval(approvalRequest.type);
        return runner.run(async ({ stores, tx: joined }) => {
          const request = await stores.delegatedApprovalRequestStore.create(
            DelegatedApprovalRequest.create({ requestId: approvalRequest.id, providerType: delegatedPolicy.type })
          );
          await this.eventEmitterService.within(joined).emit([
            delegatedApprovalDispatchRequested({
              delegatedRequestId: request.id,
              dispatchEventId: request.dispatchEventId
            })
          ]);
          return request.toJSON();
        });
      }
    };
  }

  // eslint-disable-next-line class-methods-use-this
  listDelegatedApprovalOptions() {
    return listDelegatedApprovalOptions();
  }

  validateConnection(
    { type, connectionId, projectId }: TValidateDelegatedApprovalConnectionInput,
    actor: TActorContext
  ) {
    return this.connectionAccessService.connectForProject(
      DELEGATED_APPROVAL_CONNECTION_MAP[type],
      { connectionId, projectId },
      actor
    );
  }

  async assertPlanAllowsPolicyEdit(type: DelegatedApprovalPolicyType, orgId: string) {
    await this.connectionAccessService.assertProviderOnPlan(
      DELEGATED_APPROVAL_CONNECTION_MAP[type],
      orgId,
      `Failed to update policy: ${DELEGATED_APPROVAL_NAME_MAP[type]} delegated approval is only available on plans with enterprise app connections. Upgrade your plan, or remove the delegated approver to edit this policy.`
    );
  }

  async findPolicy(policyId: string) {
    return (await this.stores.delegatedApprovalPolicyStore.findByPolicyId(policyId))?.toJSON() ?? null;
  }

  async findRequest(requestId: string) {
    return (await this.stores.delegatedApprovalRequestStore.findByRequestId(requestId))?.toJSON() ?? null;
  }

  async listRequests(requestIds: string[]) {
    if (!requestIds.length) return [];
    return (await this.stores.delegatedApprovalRequestStore.listByRequestIds(requestIds)).map((request) =>
      request.toJSON()
    );
  }

  async retryDispatch({ approvalRequest }: TRetryDelegatedApprovalDispatchInput) {
    const delegatedRequest = await this.stores.delegatedApprovalRequestStore.findByRequestId(approvalRequest.id, {
      readFrom: ReadFrom.Primary
    });
    if (!delegatedRequest) {
      throw new RuleViolationError({
        message: `Request with ID '${approvalRequest.id}' is not reviewed in an external approval system`
      });
    }

    const delegatedPolicy = approvalRequest.policyId
      ? await this.stores.delegatedApprovalPolicyStore.findByPolicyId(approvalRequest.policyId)
      : null;
    const blocker = getDelegatedApprovalRequestBlocker(approvalRequest, delegatedPolicy);
    if (blocker || !delegatedPolicy) {
      throw new RuleViolationError({
        message: RETRY_DISPATCH_BLOCKER_MESSAGES[blocker ?? DelegatedApprovalRequestBlocker.PolicyRemoved]
      });
    }

    const notResendable = () =>
      new RuleViolationError({
        message: `Only requests that failed to reach ${DELEGATED_APPROVAL_NAME_MAP[delegatedPolicy.type]} can be sent again`
      });

    if (!delegatedRequest.hasFailedDispatch) throw notResendable();

    // Conditional on failed_dispatch so it serializes with the consumer reopening the row for the event this
    // replaces: whichever takes the row first wins, and the other backs off.
    const dispatchEventId = randomUUID();
    const resent = await this.transactionRunner.run(async ({ stores, tx }) => {
      const request = await stores.delegatedApprovalRequestStore.apply(
        delegatedRequest.id,
        DelegatedRequestTransition.resend(dispatchEventId)
      );
      if (!request) throw notResendable();

      await this.eventEmitterService
        .within(tx)
        .emit([delegatedApprovalDispatchRequested({ delegatedRequestId: request.id, dispatchEventId })]);
      return request.toJSON();
    });

    return { delegatedRequest: resent, delegatedPolicy: delegatedPolicy.toJSON() };
  }

  cancelRequest(requestId: string) {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const lifecycle = this.approvalLifecycleService.within(tx);
      const locked = await lifecycle.lockRequest(requestId);
      if (locked?.status !== ApprovalRequestStatus.Pending) return null;

      // Dispatch can move the row between the read and the write, so a lost write reads the row again.
      for (let attempt = 0; attempt < DELEGATED_CANCEL_ATTEMPTS; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const delegated = await stores.delegatedApprovalRequestStore.findByRequestId(requestId, {
          readFrom: ReadFrom.Primary
        });
        if (!delegated || delegated.isFinal) break;
        // eslint-disable-next-line no-await-in-loop
        const cancelled = await stores.delegatedApprovalRequestStore.apply(
          delegated.id,
          DelegatedRequestTransition.cancel(
            delegated.status,
            `This request was cancelled in Infisical, so a decision made in ${DELEGATED_APPROVAL_NAME_MAP[delegated.providerType]} no longer applies.`
          )
        );
        if (cancelled) break;
      }

      await lifecycle.closePendingRequest(requestId, ApprovalRequestStatus.Cancelled);
      return lifecycle.lockRequest(requestId);
    });
  }

  // The approval policy must exist and be a type a delegated approval system may review, and the connection must be
  // one of the policy's org, for the system named.
  private async assertPolicyAccepts(
    { policyId, type, connectionId }: TCreateDelegatedApprovalPolicyInput,
    stores: TApprovalsStores,
    tx: TTransaction
  ) {
    const approvalPolicy = await stores.approvalPolicyStore.findById(policyId, { readFrom: ReadFrom.Primary });
    if (!approvalPolicy) {
      throw new EntityNotFoundError({ message: `Approval policy with ID '${policyId}' not found` });
    }
    const { type: policyType, organizationId } = approvalPolicy.toJSON();
    assertPolicyTypeSupportsDelegatedApproval(policyType);

    const appConnection = await this.connectionAccessService.within(tx).findById(connectionId);
    if (!appConnection || appConnection.orgId !== organizationId) {
      throw new EntityNotFoundError({ message: `App Connection with ID '${connectionId}' not found` });
    }

    const expectedApp = DELEGATED_APPROVAL_CONNECTION_MAP[type];
    const connectionApp = appConnection.app as AppConnectionProvider;
    if (connectionApp !== expectedApp) {
      throw new RuleViolationError({
        message: `${APP_CONNECTION_NAME_MAP[connectionApp]} Connection with ID '${connectionId}' cannot be used as a ${DELEGATED_APPROVAL_NAME_MAP[type]} delegated approver. Select a ${APP_CONNECTION_NAME_MAP[expectedApp]} Connection instead.`
      });
    }
  }
}
