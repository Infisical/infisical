import {
  parseEventPayload,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";

import type { TDelegatedApprovalDispatchService } from "../delegated-dispatch/service";
import {
  DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT,
  DelegatedApprovalDispatchRequestedPayloadSchema,
  TDelegatedApprovalDispatchRequestedPayload
} from "../helpers/delegated-approval-events";

// Don't rename: the outbox keys delivery state on it.
export const DELEGATED_APPROVAL_DISPATCH_CONSUMER = "delegated-approval-dispatch";

const DELEGATED_APPROVAL_DISPATCH_CONCURRENCY = 10;

// Delivers new and resent delegated requests to their delegated approval system.
export class DelegatedApprovalDispatchConsumer implements TEventConsumer<TDelegatedApprovalDispatchRequestedPayload> {
  readonly name = DELEGATED_APPROVAL_DISPATCH_CONSUMER;

  readonly dataSchema = DelegatedApprovalDispatchRequestedPayloadSchema;

  private readonly eventType = DELEGATED_APPROVAL_DISPATCH_REQUESTED_EVENT;

  constructor(private readonly dispatchService: Pick<TDelegatedApprovalDispatchService, "dispatch">) {}

  subscribesTo(eventType: string): boolean {
    return eventType === this.eventType;
  }

  // Events for one request run serially, so two of them cannot both pass the providerRequestId check.
  handle(events: TEvent[]): Promise<TEventConsumerResult[]> {
    return runEventsConcurrentlyByKey(events, {
      keyOf: (event) => DelegatedApprovalDispatchRequestedPayloadSchema.safeParse(event.data).data?.delegatedRequestId,
      concurrency: DELEGATED_APPROVAL_DISPATCH_CONCURRENCY,
      handleEvent: (event) => this.handleEvent(event)
    });
  }

  private async handleEvent(event: TEvent): Promise<TEventConsumerResult> {
    const { data, failure } = parseEventPayload(
      event,
      DelegatedApprovalDispatchRequestedPayloadSchema,
      "delegated approval dispatch"
    );
    if (failure) return failure;

    return {
      id: event.id,
      ...(await this.dispatchService.dispatch(data.delegatedRequestId, event.id, event.isFinalAttempt))
    };
  }
}
