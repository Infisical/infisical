/* eslint-disable class-methods-use-this */
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";

import type {
  TAuditStreamActivityPolicy,
  TSessionActivityOption,
  TStreamEventPayload
} from "../../ce/services/dependencies";

// Activity is any event whose type starts with ACTIVITY_EVENT_PREFIX. Without output, an `${prefix}output` event is
// withheld and the others lose eventMetadata.output, the way PAM treats command output.
const ACTIVITY_EVENT_PREFIX = "activity-";

// Only principals in configurers may route session activity, with the message PAM gives.
export class FakeAuditStreamActivityPolicy implements TAuditStreamActivityPolicy {
  readonly configurers = new Set<string>();

  assertCanConfigure = async (actor: TActorContext) => {
    if (!this.configurers.has(actor.principal.id)) {
      throw new PermissionDeniedError({
        message:
          "Only PAM product admins can send PAM session activity to a log stream or change a stream that sends it. Ask a PAM admin to make this change."
      });
    }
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
