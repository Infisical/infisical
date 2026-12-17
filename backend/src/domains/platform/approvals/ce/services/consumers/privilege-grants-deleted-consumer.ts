import { z } from "zod";

import { PrivilegeGrantsDeletedEvent } from "@app/domains/platform/access-control/ce/module";
import {
  EventResultStatus,
  parseEventPayload,
  runEventsSerially,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import { logger } from "@app/lib/logger";

import { TApprovalLifecycleService } from "../lifecycle/service";

// Don't rename: the outbox keys delivery state on it.
export const PRIVILEGE_GRANTS_DELETED_CONSUMER = "approval-privilege-grants-deleted";

const PayloadSchema = z.object({ grantIds: z.array(z.string().uuid()) });
type TPayload = z.infer<typeof PayloadSchema>;

// Closes the grants whose privileges Access Control deleted (a member removed, a privilege deleted), so a grant
// never reads as active once the access it recorded is gone.
export class PrivilegeGrantsDeletedConsumer implements TEventConsumer<TPayload> {
  readonly name = PRIVILEGE_GRANTS_DELETED_CONSUMER;

  readonly dataSchema = PayloadSchema;

  constructor(private readonly lifecycle: Pick<TApprovalLifecycleService, "revokeGrantsOfDeletedPrivileges">) {}

  private readonly eventType = PrivilegeGrantsDeletedEvent.type;

  subscribesTo(eventType: string): boolean {
    return eventType === this.eventType;
  }

  handle(events: TEvent[]): Promise<TEventConsumerResult[]> {
    return runEventsSerially(events, (event) => this.handleEvent(event));
  }

  private async handleEvent(event: TEvent): Promise<TEventConsumerResult> {
    const payload = parseEventPayload(event, PayloadSchema, "approval privilege grants deleted");
    if (payload.failure) return payload.failure;
    try {
      await this.lifecycle.revokeGrantsOfDeletedPrivileges(payload.data.grantIds);
      return { id: event.id, status: EventResultStatus.Delivered };
    } catch (error) {
      logger.error(error, `Failed to revoke the grants of deleted privileges [eventId=${event.id}]`);
      return {
        id: event.id,
        status: event.isFinalAttempt ? EventResultStatus.Failed : EventResultStatus.Retry,
        error: (error as Error).message
      };
    }
  }
}
