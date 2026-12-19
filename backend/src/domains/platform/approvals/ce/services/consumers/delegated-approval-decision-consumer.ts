import {
  parseEventPayload,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";

import type { TDelegatedApprovalDecisionService } from "../delegated-decision/service";
import {
  DelegatedApprovalCallbackEventPayloadSchema,
  isDelegatedApprovalCallbackEvent,
  TDelegatedApprovalCallbackEventPayload
} from "../helpers/delegated-approval-events";

// Don't rename: the outbox keys delivery state on it.
export const DELEGATED_APPROVAL_DECISION_CONSUMER = "delegated-approval-decision";

const DELEGATED_APPROVAL_DECISION_CONCURRENCY = 10;

// Reads back the decision an accepted callback announced. Up to 10 requests at once, one request's events serially.
export class DelegatedApprovalDecisionConsumer implements TEventConsumer<TDelegatedApprovalCallbackEventPayload> {
  readonly name = DELEGATED_APPROVAL_DECISION_CONSUMER;

  readonly dataSchema = DelegatedApprovalCallbackEventPayloadSchema;

  private readonly isSubscribed = isDelegatedApprovalCallbackEvent;

  constructor(private readonly decisionService: Pick<TDelegatedApprovalDecisionService, "applyDecision">) {}

  subscribesTo(eventType: string): boolean {
    return this.isSubscribed(eventType);
  }

  handle(events: TEvent[]): Promise<TEventConsumerResult[]> {
    return runEventsConcurrentlyByKey(events, {
      keyOf: (event) => DelegatedApprovalCallbackEventPayloadSchema.safeParse(event.data).data?.delegatedRequestId,
      concurrency: DELEGATED_APPROVAL_DECISION_CONCURRENCY,
      handleEvent: (event) => this.handleEvent(event)
    });
  }

  private async handleEvent(event: TEvent): Promise<TEventConsumerResult> {
    const { data, failure } = parseEventPayload(
      event,
      DelegatedApprovalCallbackEventPayloadSchema,
      "delegated approval callback"
    );
    if (failure) return failure;

    const { delegatedRequestId, externalId } = data;
    const outcome = await this.decisionService.applyDecision({
      delegatedRequestId,
      externalId,
      isFinalAttempt: event.isFinalAttempt
    });
    return { id: event.id, ...outcome };
  }
}
