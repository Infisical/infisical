import type { TAuditLogRouterServices, TAuditLogStreamRouterServices, TDomains } from "@app/domains/domains";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

// What every Audit Log Storage router takes, over Audit Log Core and the legacy telemetry service.
export const buildAuditLogRouterDeps = (
  server: FastifyZodProvider,
  domains: TDomains
): TAuditLogRouterServices & TAuditLogStreamRouterServices => {
  const { auditLogQueryService, auditLogSettingsService, auditLogStorageService, auditLogStreamsService } =
    domains.auditLogStorageEe;
  return {
    auditLogQueryService,
    auditLogSettingsService,
    auditLogStorageService,
    auditLogStreamsService,
    auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
    telemetry: domainTelemetryRecorder(() => server.services.telemetry)
  };
};
