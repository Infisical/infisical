import { TDomains } from "@app/domains/domains";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

// What every KMIP router takes, over Audit Log Core and the legacy telemetry service.
export const buildKmipRouterDeps = (server: FastifyZodProvider, domains: TDomains) => ({
  auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
  // Read per call: routes register before the services exist when the OpenAPI spec is generated.
  actorContextService: {
    system: (input: Parameters<typeof server.services.actorContextService.system>[0]) =>
      server.services.actorContextService.system(input)
  },
  telemetry: domainTelemetryRecorder(() => server.services.telemetry),
  kmipClientService: domains.kmipEe.kmipClientService,
  kmipOperationService: domains.kmipEe.kmipOperationService,
  kmipServerService: domains.kmipEe.kmipServerService,
  kmipServerLoginService: domains.kmipEe.kmipServerLoginService
});
