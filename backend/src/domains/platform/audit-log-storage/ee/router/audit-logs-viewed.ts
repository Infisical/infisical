import type { FastifyRequest } from "fastify";

import { TelemetryEventType, type TTelemetryRecorder } from "@app/domains/lib/telemetry";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

export const recordAuditLogsViewed = (
  telemetry: TTelemetryRecorder,
  req: FastifyRequest,
  view: { projectId?: string; resultCount: number; startDate: string; endDate: string }
) => {
  const orgId = req.actor.org.id;
  telemetry.record(req, {
    event: TelemetryEventType.AuditLogsViewed,
    organizationId: orgId,
    // The MCP tool and pods of the previous release share this key, so a viewer's event is sent once an hour.
    dedup: {
      key: (distinctId) => KeyStorePrefixes.TelemetryAuditLogsViewed(orgId, distinctId),
      ttlSeconds: KeyStoreTtls.TelemetryAuditLogsViewedInSeconds
    },
    properties: {
      orgId,
      projectId: view.projectId,
      resultCount: view.resultCount,
      dateRangeStart: view.startDate,
      dateRangeEnd: view.endDate,
      actorType: req.actor.principal.type
    }
  });
};
