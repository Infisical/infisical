import { TCliReleaseReader, TDomains, TResourceLoginTelemetry } from "@app/domains/domains";
import { logger } from "@app/lib/logger";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

// What every Gateway router takes, over Audit Log Core, Telemetry Core and the legacy update check service.
export const buildGatewayRouterDeps = (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService } = domains.auditLogCore;
  // Read per call: routes register before the services exist when the OpenAPI spec is generated.
  const actorContextService = {
    system: (input: Parameters<typeof server.services.actorContextService.system>[0]) =>
      server.services.actorContextService.system(input)
  };

  const loginTelemetry: TResourceLoginTelemetry = {
    recordLogin: ({ resourceType, resourceId, orgId, method }) => {
      void server.services.telemetry
        .record({
          event: TelemetryEventType.ResourceAuthMethodLogin,
          distinctId: `${resourceType}-${resourceId}`,
          organizationId: orgId,
          properties: { resourceType, resourceId, orgId, method }
        })
        .catch((err) => {
          logger.error(err, `Failed to send telemetry [${resourceType}Id=${resourceId}]`);
        });
    }
  };

  const cliReleaseReader: TCliReleaseReader = {
    getCliReleases: () => server.services.updateCheck.getCliReleases()
  };

  return {
    auditLogRecorderService,
    actorContextService,
    telemetry: domainTelemetryRecorder(() => server.services.telemetry),
    loginTelemetry,
    cliReleaseReader,
    gatewayService: domains.gatewayEe.gatewayService,
    gatewayPoolService: domains.gatewayEe.gatewayPoolService,
    gatewayLoginService: domains.gatewayEe.gatewayLoginService,
    relayService: domains.gatewayEe.relayService
  };
};
