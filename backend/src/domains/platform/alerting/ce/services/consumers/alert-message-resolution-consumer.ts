import {
  EventResultStatus,
  parseEventPayload,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";

import { TAlertMessageResolutionService } from "../alert-message-resolution/service";
import { AlertMessageUpdateFailedEventV1 } from "../helpers/alert-events";
import { TAlertProviderRegistry } from "../provider-registry/registry";
import { AlertEventPayloadSchema, TAlertEventPayload } from "./alert-event-payload";

// Don't rename: the outbox keys delivery state on it.
export const ALERT_MESSAGE_RESOLUTION_CONSUMER = "alert-message-resolution";

const RESOLUTION_ORG_CONCURRENCY = 5;

// Edits stored Slack alert messages when their targets close, and retries an edit that failed right after posting.
export class AlertMessageResolutionConsumer implements TEventConsumer<TAlertEventPayload> {
  readonly name = ALERT_MESSAGE_RESOLUTION_CONSUMER;

  readonly dataSchema = AlertEventPayloadSchema;

  constructor(
    private readonly registry: Pick<TAlertProviderRegistry, "messageClosingKeys">,
    private readonly alertMessageResolutionService: TAlertMessageResolutionService
  ) {}

  subscribesTo(eventType: string): boolean {
    return eventType === AlertMessageUpdateFailedEventV1.type || this.registry.messageClosingKeys().has(eventType);
  }

  handle(events: TEvent[]): Promise<TEventConsumerResult[]> {
    return runEventsConcurrentlyByKey(events, {
      keyOf: (event) => AlertEventPayloadSchema.safeParse(event.data).data?.orgId,
      concurrency: RESOLUTION_ORG_CONCURRENCY,
      handleEvent: (event) => this.handleEvent(event)
    });
  }

  private async handleEvent(event: TEvent): Promise<TEventConsumerResult> {
    const { id } = event;
    const payload = parseEventPayload(event, AlertEventPayloadSchema, "alert message resolution");
    if (payload.failure) return payload.failure;
    const { orgId, projectId, resourceType, targetIds } = payload.data;

    const errors = await this.alertMessageResolutionService.resolveMessages({
      orgId,
      projectId,
      resourceType,
      targetIds
    });
    if (errors.length === 0) return { id, status: EventResultStatus.Delivered };
    return {
      id,
      status: event.isFinalAttempt ? EventResultStatus.Failed : EventResultStatus.Retry,
      error: errors.join("; ")
    };
  }
}
