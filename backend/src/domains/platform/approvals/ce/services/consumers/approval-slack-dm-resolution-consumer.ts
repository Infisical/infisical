import {
  AlertEventPayloadSchema,
  TAlertEventPayload,
  TAlertProviderRegistry
} from "@app/domains/platform/alerting/ce/module";
import {
  EventResultStatus,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";

import { TApprovalSlackDirectMessageService } from "../slack-direct-messages/service";

// Don't rename: the outbox keys delivery state on it, and pods of the previous release share it.
export const APPROVAL_SLACK_DM_RESOLUTION_CONSUMER = "approval-slack-dm-resolution";

const RESOLUTION_ORG_CONCURRENCY = 5;

// Rewrites approvers' Slack DMs when the request they ask about closes, on the same events that close alert messages.
export class ApprovalSlackDmResolutionConsumer implements TEventConsumer<TAlertEventPayload> {
  readonly name = APPROVAL_SLACK_DM_RESOLUTION_CONSUMER;

  readonly dataSchema = AlertEventPayloadSchema;

  constructor(
    private readonly slackDirectMessageService: Pick<TApprovalSlackDirectMessageService, "rewriteClosed">,
    private readonly alertProviderRegistry: Pick<TAlertProviderRegistry, "messageClosingKeys">
  ) {}

  subscribesTo(eventType: string): boolean {
    return this.alertProviderRegistry.messageClosingKeys().has(eventType);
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
    const payload = AlertEventPayloadSchema.safeParse(event.data);
    if (!payload.success) {
      return { id, status: EventResultStatus.Failed, error: "Unreadable alert event payload" };
    }

    const errors = await this.slackDirectMessageService.rewriteClosed(payload.data);
    if (errors.length === 0) return { id, status: EventResultStatus.Delivered };
    return {
      id,
      status: event.isFinalAttempt ? EventResultStatus.Failed : EventResultStatus.Retry,
      error: errors.join("; ")
    };
  }
}
