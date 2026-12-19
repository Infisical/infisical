import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";

import type { TAuditStreamActivityPolicy, TSessionActivityOption, TStreamEventPayload } from "../services/dependencies";

// Only principals in configurers may route session activity; payloads in activityEventIds are activity events, which
// a stream receives only when its option is on.
export class FakeAuditStreamActivityPolicy implements TAuditStreamActivityPolicy {
  readonly configurers = new Set<string>();

  readonly activityEventIds = new Set<string>();

  async assertCanConfigure(actor: TActorContext): Promise<void> {
    if (!this.configurers.has(actor.principal.id)) {
      throw new PermissionDeniedError({
        message:
          "Only PAM product admins can send PAM session activity to a log stream or change a stream that sends it. Ask a PAM admin to make this change."
      });
    }
  }

  isActivityEvent(payload: TStreamEventPayload): boolean {
    return this.activityEventIds.has(payload.id);
  }

  // eslint-disable-next-line class-methods-use-this
  prepareForDelivery(payload: TStreamEventPayload, option: TSessionActivityOption | null): TStreamEventPayload | null {
    return option ? payload : null;
  }
}
