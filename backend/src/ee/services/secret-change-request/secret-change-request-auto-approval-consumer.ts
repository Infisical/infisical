import {
  EventResultStatus,
  parseEventPayload,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import {
  SECRET_CHANGE_REQUEST_AUTO_APPROVAL_REQUESTED_EVENT,
  SecretChangeRequestAutoApprovalRequestedPayloadSchema,
  TSecretChangeRequestAutoApprovalRequestedPayload
} from "./secret-change-request-events";
import { TSecretChangeRequestServiceFactory } from "./secret-change-request-service";

export const SECRET_CHANGE_REQUEST_AUTO_APPROVAL_CONSUMER = "secret-change-request-auto-approval";

const SECRET_CHANGE_REQUEST_AUTO_APPROVAL_CONCURRENCY = 5;

type TSecretChangeRequestAutoApprovalConsumerDep = {
  secretChangeRequestService: Pick<TSecretChangeRequestServiceFactory, "evaluateAutoApprovalInBackground">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

export const secretChangeRequestAutoApprovalConsumerFactory = ({
  secretChangeRequestService,
  auditLogService
}: TSecretChangeRequestAutoApprovalConsumerDep): TEventConsumer<TSecretChangeRequestAutoApprovalRequestedPayload> => {
  const $handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const { data, failure } = parseEventPayload(
      event,
      SecretChangeRequestAutoApprovalRequestedPayloadSchema,
      "secret change request auto-approval"
    );
    if (failure) return failure;

    const { approvalRequestId } = data;
    let result: Awaited<ReturnType<TSecretChangeRequestServiceFactory["evaluateAutoApprovalInBackground"]>>;
    try {
      result = await secretChangeRequestService.evaluateAutoApprovalInBackground({ approvalRequestId });
    } catch (error) {
      logger.error(error, `Auto-approval of secret change request failed [requestId=${approvalRequestId}]`);
      return {
        id: event.id,
        status: event.isFinalAttempt ? EventResultStatus.Failed : EventResultStatus.Retry,
        error: error instanceof Error ? error.message : "Unknown error"
      };
    }

    if (result?.isApproved) {
      try {
        await auditLogService.createAuditLog({
          actor: { type: ActorType.PLATFORM, metadata: {} },
          orgId: result.orgId,
          projectId: result.projectId,
          event: { type: EventType.SECRET_APPROVAL_REQUEST_AUTO_APPROVAL, metadata: result.auditMetadata }
        });
      } catch (error) {
        logger.error(error, `Failed to audit auto-approval of secret change request [requestId=${approvalRequestId}]`);
      }
    }

    return { id: event.id, status: EventResultStatus.Delivered };
  };

  return {
    name: SECRET_CHANGE_REQUEST_AUTO_APPROVAL_CONSUMER,
    dataSchema: SecretChangeRequestAutoApprovalRequestedPayloadSchema,
    subscribesTo: (type: string) => type === SECRET_CHANGE_REQUEST_AUTO_APPROVAL_REQUESTED_EVENT,
    handle: (events) =>
      runEventsConcurrentlyByKey(events, {
        keyOf: (event) =>
          SecretChangeRequestAutoApprovalRequestedPayloadSchema.safeParse(event.data).data?.approvalRequestId,
        concurrency: SECRET_CHANGE_REQUEST_AUTO_APPROVAL_CONCURRENCY,
        handleEvent: $handleEvent
      })
  };
};
