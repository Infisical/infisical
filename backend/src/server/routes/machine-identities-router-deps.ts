import { TDomains } from "@app/domains/domains";
import { TMachineIdentitiesRouterDeps } from "@app/domains/platform/machine-identities/ce/module";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

export const buildMachineIdentitiesRouterDeps = (
  server: FastifyZodProvider,
  domains: TDomains
): TMachineIdentitiesRouterDeps => ({
  identityService: domains.machineIdentities.identityService,
  projectIdentityService: domains.machineIdentities.projectIdentityService,
  auditLogRecorderService: domains.auditLog.auditLogRecorderService,
  telemetry: domainTelemetryRecorder(() => server.services.telemetry)
});
