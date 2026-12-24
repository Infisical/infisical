import { TDomains } from "@app/domains/domains";
import {
  TIdentityLoginTelemetry,
  TMachineIdentitiesRouterDeps
} from "@app/domains/platform/machine-identities/ce/module";
import { logger } from "@app/lib/logger";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

export const buildMachineIdentitiesRouterDeps = (
  server: FastifyZodProvider,
  domains: TDomains
): TMachineIdentitiesRouterDeps => {
  // Read per call: routes register before the services exist when the OpenAPI spec is generated.
  const actorContextService = {
    system: (input: Parameters<typeof server.services.actorContextService.system>[0]) =>
      server.services.actorContextService.system(input)
  };

  const loginTelemetry: TIdentityLoginTelemetry = {
    recordLogin: ({ identityId, orgId, authMethod }) => {
      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.MachineIdentityLogin,
          distinctId: `identity-${identityId}`,
          organizationId: orgId,
          properties: { identityId, orgId, authMethod }
        })
        .catch((error) => {
          logger.error(error, `Failed to send telemetry event [identityId=${identityId}]`);
        });
    }
  };

  return {
    identityService: domains.machineIdentities.identityService,
    projectIdentityService: domains.machineIdentities.projectIdentityService,
    universalAuthService: domains.machineIdentities.universalAuthService,
    tokenAuthService: domains.machineIdentities.tokenAuthService,
    awsAuthService: domains.machineIdentities.awsAuthService,
    gcpAuthService: domains.machineIdentities.gcpAuthService,
    azureAuthService: domains.machineIdentities.azureAuthService,
    aliCloudAuthService: domains.machineIdentities.aliCloudAuthService,
    ociAuthService: domains.machineIdentities.ociAuthService,
    jwtAuthService: domains.machineIdentities.jwtAuthService,
    kubernetesAuthService: domains.machineIdentities.kubernetesAuthService,
    oidcAuthService: domains.machineIdentities.oidcAuthService,
    spiffeAuthService: domains.machineIdentities.spiffeAuthService,
    tlsCertAuthService: domains.machineIdentities.tlsCertAuthService,
    clientCertificateHeaderKeys: domains.machineIdentities.clientCertificateHeaderKeys,
    ldapAuthService: domains.machineIdentities.ldapAuthService,
    auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
    actorContextService,
    telemetry: domainTelemetryRecorder(() => server.services.telemetry),
    loginTelemetry
  };
};
