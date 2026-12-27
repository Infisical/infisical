import type { TActorContext } from "@app/domains/lib/actor-context";
import { EventType, type TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TAlertDeliveryFailure } from "../dependencies";

export const recordDeliveryFailureAuditLog =
  ({
    auditLogRecorderService,
    actorContextService
  }: {
    auditLogRecorderService: Pick<TAuditLogRecorderService, "record">;
    actorContextService: { system(input: { orgId: string }): Promise<TActorContext> };
  }) =>
  async ({ orgId, projectId, ...metadata }: TAlertDeliveryFailure): Promise<void> => {
    const actor = await actorContextService.system({ orgId });
    await auditLogRecorderService.record(actor, {
      ...(projectId ? { projectId } : {}),
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event: { type: EventType.ALERT_DELIVERY_FAILED, metadata }
    });
  };
