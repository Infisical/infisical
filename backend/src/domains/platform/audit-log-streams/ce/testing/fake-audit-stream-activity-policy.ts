/* eslint-disable class-methods-use-this */
import { PermissionDeniedError } from "@app/domains/lib/errors";

import type { TAuditStreamActivityPolicy, TSessionActivityOption, TStreamEventPayload } from "../services/dependencies";

// Activity is any event whose type starts with ACTIVITY_EVENT_PREFIX. Without output, an `${prefix}output` event is
// withheld and the others lose eventMetadata.output, the way PAM treats command output.
export const ACTIVITY_EVENT_PREFIX = "activity-";

export class FakeAuditStreamActivityPolicy implements TAuditStreamActivityPolicy {
  // Set to make assertCanConfigure refuse with this message.
  refuseWith: string | null = null;

  assertCanConfigure = async () => {
    if (this.refuseWith) throw new PermissionDeniedError({ message: this.refuseWith });
  };

  isActivityEvent = (payload: TStreamEventPayload) =>
    typeof payload.eventType === "string" && payload.eventType.startsWith(ACTIVITY_EVENT_PREFIX);

  prepareForDelivery = (payload: TStreamEventPayload, option: TSessionActivityOption | null) => {
    if (!option) return null;
    if (option.includeOutput) return payload;
    if (payload.eventType === `${ACTIVITY_EVENT_PREFIX}output`) return null;
    const { output, ...eventMetadata } = (payload.eventMetadata ?? {}) as Record<string, unknown>;
    return { ...payload, eventMetadata };
  };
}
