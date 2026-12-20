import type { TAuditLogRouterDeps, TAuditLogStreamRouterDeps, TDomains } from "@app/domains/domains";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

// What every Audit Log Streams router takes, over Audit Log Core and the legacy telemetry service.
export const buildAuditLogRouterDeps = (
  server: FastifyZodProvider,
  domains: TDomains
): TAuditLogRouterDeps & TAuditLogStreamRouterDeps => {
  const { auditLogQueryService, auditLogSettingsService, auditLogStorageService, auditLogStreamsService } =
    domains.auditLogStreamsEe;
  return {
    auditLogQueryService,
    auditLogSettingsService,
    auditLogStorageService,
    auditLogStreamsService,
    auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
    telemetry: domainTelemetryRecorder(() => server.services.telemetry)
  };
};
