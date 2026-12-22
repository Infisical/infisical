import { z } from "zod";

import {
  EventResultStatus,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import {
  PAM_FOLDER_RESOURCE_TYPE,
  PamAccessRequestCancelledEventV1,
  PamAccessRequestEvent,
  PamAccessRequestExpiredEventV1
} from "@app/ee/services/pam-access-request/pam-access-request-events";

import { TPamSlackRequestService } from "./pam-slack-request-service";

export const PAM_SLACK_REQUEST_CARD_CONSUMER = "pam-slack-request-card";

const CARD_ORG_CONCURRENCY = 5;

const CARD_EVENT_TYPES = new Set<string>([
  PamAccessRequestEvent.Approved,
  PamAccessRequestEvent.Denied,
  PamAccessRequestEvent.Bypassed,
  PamAccessRequestCancelledEventV1.type,
  PamAccessRequestExpiredEventV1.type
]);

const CardEventDataSchema = z
  .object({
    orgId: z.string().uuid(),
    resourceType: z.literal(PAM_FOLDER_RESOURCE_TYPE),
    targetIds: z.array(z.string()).min(1)
  })
  .passthrough();

export const pamSlackRequestCardConsumerFactory = ({
  pamSlackRequestService
}: {
  pamSlackRequestService: Pick<TPamSlackRequestService, "syncCards">;
}): TEventConsumer => {
  const $handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const { id } = event;
    const payload = CardEventDataSchema.safeParse(event.data);
    if (!payload.success) return { id, status: EventResultStatus.Failed, error: "Unreadable PAM access request event" };

    const requestIds = payload.data.targetIds.filter((targetId) => z.string().uuid().safeParse(targetId).success);
    if (requestIds.length === 0) return { id, status: EventResultStatus.Delivered };

    const errors = await pamSlackRequestService.syncCards(payload.data.orgId, requestIds);
    if (errors.length === 0) return { id, status: EventResultStatus.Delivered };
    return {
      id,
      status: event.isFinalAttempt ? EventResultStatus.Failed : EventResultStatus.Retry,
      error: errors.join("; ")
    };
  };

  return {
    name: PAM_SLACK_REQUEST_CARD_CONSUMER,
    dataSchema: CardEventDataSchema,
    subscribesTo: (eventType: string) => CARD_EVENT_TYPES.has(eventType),
    handle: (events: TEvent[]) =>
      runEventsConcurrentlyByKey(events, {
        keyOf: (event) => CardEventDataSchema.safeParse(event.data).data?.orgId,
        concurrency: CARD_ORG_CONCURRENCY,
        handleEvent: $handleEvent
      })
  };
};
