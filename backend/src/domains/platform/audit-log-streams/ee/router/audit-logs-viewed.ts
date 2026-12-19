import type { FastifyRequest } from "fastify";

import { PostHogEventTypes, type TTelemetryRecorder } from "@app/domains/lib/telemetry";

// Frozen: KeyStorePrefixes.TelemetryAuditLogsViewed and its TTL in @app/keystore/keystore, shared with pods of the
// previous release, so a deploy doesn't send a viewer's event twice within the hour.
const viewedKey = (orgId: string) => (distinctId: string) => `telemetry-audit-logs-viewed:${orgId}:${distinctId}`;
const VIEWED_DEDUP_SECONDS = 3600;

export const recordAuditLogsViewed = (
  telemetry: TTelemetryRecorder,
  req: FastifyRequest,
  view: { projectId?: string; resultCount: number; startDate: string; endDate: string }
) => {
  const orgId = req.actor.org.id;
  telemetry.record(req, {
    event: PostHogEventTypes.AuditLogsViewed,
    organizationId: orgId,
    dedup: { key: viewedKey(orgId), ttlSeconds: VIEWED_DEDUP_SECONDS },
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
