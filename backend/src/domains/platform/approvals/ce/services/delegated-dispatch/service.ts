import { UnrecoverableError } from "bullmq";

import { ProjectType } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { EventResultStatus, MAX_OUTBOX_ATTEMPTS, TEventConsumerResult } from "@app/domains/platform/events/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { logger } from "@app/lib/logger";

import { DelegatedRequestTransition } from "../../models/delegated-request-transition";
import { ApprovalRequestStatus } from "../../models/enums";
import type { TDelegatedApprovalCallbackService } from "../delegated-callback/service";
import {
  TApprovalsLegacyPorts,
  TApprovalsStores,
  TDelegatedApprovalDispatchInput,
  TDelegatedApprovalProviders
} from "../dependencies";
import { TApprovalsPoolStores } from "../helpers/approval-context";
import {
  DelegatedApprovalRequestBlocker,
  getDelegatedApprovalDispatchDetailsBuilder,
  getDelegatedApprovalProvider,
  getDelegatedApprovalRequestBlocker,
  loadDelegatedApprovalContext,
  requireDelegatedApprovalConnection,
  toDelegatedApprovalFailure
} from "../helpers/delegated-approval";
import { DELEGATED_APPROVAL_DISPATCH_RETRY_HINT } from "../helpers/delegated-approval-constants";
import type { TApprovalLifecycleService } from "../lifecycle/service";

const BLOCKER_MESSAGES: Record<DelegatedApprovalRequestBlocker, string> = {
  [DelegatedApprovalRequestBlocker.Missing]: "The approval request no longer exists.",
  [DelegatedApprovalRequestBlocker.NotPending]:
    "The approval request is no longer pending, so it was not sent to the delegated approval system.",
  [DelegatedApprovalRequestBlocker.Expired]:
    "The approval request expired before it could be sent to the delegated approval system. Create the request again.",
  [DelegatedApprovalRequestBlocker.PolicyRemoved]:
    "The policy's delegated approver was removed before the request could be sent. Configure a delegated approver on the policy and create the request again."
};

export type TDelegatedApprovalDispatchService = {
  // Delivers the request to its delegated approval system for the dispatch event with this id. Retry means the
  // outbox should try again; Failed means the request was closed or cannot be sent.
  dispatch(
    delegatedRequestId: string,
    eventId: string,
    isFinalAttempt: boolean
  ): Promise<Omit<TEventConsumerResult, "id">>;
};

export class DelegatedApprovalDispatchService implements TDelegatedApprovalDispatchService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly approvalLifecycleService: Pick<TApprovalLifecycleService, "within">,
    private readonly delegatedApprovalCallbackService: Pick<
      TDelegatedApprovalCallbackService,
      "getCallbackUrl" | "getOrIssueCallbackToken"
    >,
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly connectionAccessService: Pick<TConnectionAccessService, "revealMany">,
    private readonly providers: TDelegatedApprovalProviders,
    private readonly legacyPorts: { get(): TApprovalsLegacyPorts }
  ) {}

  async dispatch(
    delegatedRequestId: string,
    eventId: string,
    isFinalAttempt: boolean
  ): Promise<Omit<TEventConsumerResult, "id">> {
    const context = await loadDelegatedApprovalContext(delegatedRequestId, this.stores);
    if (!context) {
      logger.warn(
        `Delegated approval request no longer exists, skipping dispatch [delegatedRequestId=${delegatedRequestId}]`
      );
      return { status: EventResultStatus.Delivered };
    }

    const { delegatedRequest, approvalRequest, delegatedPolicy } = context;

    if (delegatedRequest.isSupersededFor(eventId)) {
      logger.info(
        `Delegated approval dispatch was superseded by a newer resend, skipping [delegatedRequestId=${delegatedRequestId}] [eventId=${eventId}]`
      );
      return { status: EventResultStatus.Delivered };
    }

    if (!delegatedRequest.isAwaitingDispatch) {
      logger.info(
        `Delegated approval request is not awaiting dispatch, skipping [delegatedRequestId=${delegatedRequestId}] [status=${delegatedRequest.status}]`
      );
      return { status: EventResultStatus.Delivered };
    }

    if (delegatedRequest.providerRequestId) {
      logger.info(
        `Delegated approval request was already delivered, skipping [delegatedRequestId=${delegatedRequestId}] [providerRequestId=${delegatedRequest.providerRequestId}]`
      );
      return { status: EventResultStatus.Delivered };
    }

    if (delegatedRequest.hasFailedDispatch) {
      const reopened = await this.stores.delegatedApprovalRequestStore.apply(
        delegatedRequestId,
        DelegatedRequestTransition.reopenDispatch(eventId)
      );
      if (!reopened) {
        logger.info(
          `Delegated approval request was resent or closed before this dispatch started, skipping [delegatedRequestId=${delegatedRequestId}] [eventId=${eventId}]`
        );
        return { status: EventResultStatus.Delivered };
      }
    }

    try {
      const blocker = getDelegatedApprovalRequestBlocker(approvalRequest, delegatedPolicy);
      if (blocker || !approvalRequest || !delegatedPolicy) {
        throw new UnrecoverableError(BLOCKER_MESSAGES[blocker ?? DelegatedApprovalRequestBlocker.Missing]);
      }

      const provider = getDelegatedApprovalProvider(this.providers, delegatedPolicy.type);
      const buildDetails = getDelegatedApprovalDispatchDetailsBuilder(
        this.legacyPorts.get().delegatedApproval.dispatchDetailsBuilders,
        approvalRequest.type
      );
      const details = buildDetails(approvalRequest);

      const callbackUrl = this.delegatedApprovalCallbackService.getCallbackUrl();
      if (!callbackUrl) {
        throw new UnrecoverableError(
          "SITE_URL must be configured so the delegated approval system can call Infisical back."
        );
      }

      const [project, rawConnection] = await Promise.all([
        this.projectsService.findProject(approvalRequest.projectId, { readFrom: ReadFrom.Primary }),
        this.connectionAccessService
          .revealMany(
            [delegatedPolicy.connectionId],
            { orgId: approvalRequest.organizationId },
            { readFrom: ReadFrom.Primary }
          )
          .then(([connection]) => connection)
      ]);
      if (!project) {
        throw new UnrecoverableError("The project of the approval request no longer exists.");
      }

      const connection = requireDelegatedApprovalConnection({
        rawConnection,
        delegatedPolicy,
        organizationId: approvalRequest.organizationId
      });

      const callbackToken = await this.delegatedApprovalCallbackService.getOrIssueCallbackToken({
        delegatedRequest
      });
      if (!callbackToken) {
        throw new UnrecoverableError(
          "A callback token could not be issued for this request. Create the request again."
        );
      }

      const input: TDelegatedApprovalDispatchInput = {
        delegatedRequestId,
        approvalRequestId: approvalRequest.id,
        organizationId: approvalRequest.organizationId,
        productType: project.type as ProjectType,
        project: { id: project.id, name: project.name },
        requester: { name: approvalRequest.requesterName, email: approvalRequest.requesterEmail },
        justification: approvalRequest.justification ?? null,
        callback: { url: callbackUrl, token: callbackToken },
        details
      };

      const { providerRequestId, providerDetails } = await provider.dispatch(input, connection);

      const waitingRequest = await this.stores.delegatedApprovalRequestStore.apply(
        delegatedRequestId,
        DelegatedRequestTransition.deliver(providerRequestId, providerDetails)
      );
      if (!waitingRequest) {
        await this.stores.delegatedApprovalRequestStore.apply(
          delegatedRequestId,
          DelegatedRequestTransition.recordDelivery(providerRequestId, providerDetails)
        );
        logger.warn(
          `Delegated approval request left pending dispatch while it was being delivered [delegatedRequestId=${delegatedRequestId}] [providerRequestId=${providerRequestId}]`
        );
      }

      logger.info(
        `Delegated approval request delivered [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequest.id}] [provider=${delegatedPolicy.type}] [providerRequestId=${providerRequestId}] [recordNumber=${providerDetails?.recordNumber ?? "none"}]`
      );
      return { status: EventResultStatus.Delivered };
    } catch (error) {
      const { terminal, message, logContext } = toDelegatedApprovalFailure(error);

      if (!terminal && isFinalAttempt && approvalRequest) {
        await this.closeAfterExhaustedAttempts({
          delegatedRequestId,
          eventId,
          approvalRequestId: approvalRequest.id,
          statusReason: `${message} Infisical could not send this request after ${MAX_OUTBOX_ATTEMPTS} attempts and closed it. Create a new request.`
        });
        logger.error(
          logContext,
          `Delegated approval dispatch attempts ran out, request closed [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequest.id}]`
        );
        return { status: EventResultStatus.Failed, error: message };
      }

      // The row is failed_dispatch throughout, which is what makes the manual resend available while the
      // outbox is still retrying.
      await this.markDispatchFailed(
        delegatedRequestId,
        eventId,
        terminal ? message : `${message} ${DELEGATED_APPROVAL_DISPATCH_RETRY_HINT}`
      );

      const logMessage = `Delegated approval dispatch failed [delegatedRequestId=${delegatedRequestId}] [terminal=${terminal}]`;
      if (terminal) {
        logger.error(logContext, logMessage);
        return { status: EventResultStatus.Failed, error: message };
      }
      logger.warn(logContext, logMessage);
      return { status: EventResultStatus.Retry, error: message };
    }
  }

  private async markDispatchFailed(delegatedRequestId: string, eventId: string, statusReason: string) {
    try {
      await this.stores.delegatedApprovalRequestStore.apply(
        delegatedRequestId,
        DelegatedRequestTransition.failDispatch(eventId, statusReason)
      );
    } catch (error) {
      logger.error(
        error,
        `Failed to record delegated approval dispatch failure [delegatedRequestId=${delegatedRequestId}]`
      );
    }
  }

  private async closeAfterExhaustedAttempts({
    delegatedRequestId,
    eventId,
    approvalRequestId,
    statusReason
  }: {
    delegatedRequestId: string;
    eventId: string;
    approvalRequestId: string;
    statusReason: string;
  }) {
    try {
      await this.transactionRunner.run(async ({ stores, tx }) => {
        const lifecycle = this.approvalLifecycleService.within(tx);
        await lifecycle.lockRequest(approvalRequestId);
        const closed = await stores.delegatedApprovalRequestStore.apply(
          delegatedRequestId,
          DelegatedRequestTransition.closeUndelivered(eventId, statusReason)
        );
        if (!closed) return;

        await lifecycle.closePendingRequest(approvalRequestId, ApprovalRequestStatus.Cancelled);
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to close a delegated approval request whose dispatch attempts ran out [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequestId}]`
      );
    }
  }
}
