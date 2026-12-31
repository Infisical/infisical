import {
  registerSecretScanningDataSourceRouters,
  registerSecretScanningRouter,
  type TDomains
} from "@app/domains/domains";
import {
  registerSecretRotationV2Router,
  SECRET_ROTATION_REGISTER_ROUTER_MAP
} from "@app/ee/routes/v2/secret-rotation-v2-routers";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";
import { withRoutePrefix } from "@app/server/lib/with-route-prefix";
import { injectSecretScanningProjectId } from "@app/server/plugins/inject-secret-scanning-project-id";

import { registerSecretApprovalPolicyRouter } from "./secret-approval-policy-router";
import { registerSecretScanningProjectRouter } from "./secret-scanning-project-router";
import { registerSecretVersionRouter } from "./secret-version-router";

export const registerV2EERoutes = async (server: FastifyZodProvider, { domains }: { domains: TDomains }) => {
  await server.register(registerSecretApprovalPolicyRouter, { prefix: "/secret-approvals" });

  await server.register(
    async (secretRotationV2Router) => {
      // register generic secret rotation endpoints
      await secretRotationV2Router.register(registerSecretRotationV2Router);

      // register service specific secret rotation endpoints (secret-rotations/postgres-credentials, etc.)
      for await (const [type, router] of Object.entries(SECRET_ROTATION_REGISTER_ROUTER_MAP)) {
        await router(withRoutePrefix(secretRotationV2Router, `/${type}`));
      }
    },
    { prefix: "/secret-rotations" }
  );

  await server.register(
    async (secretScanningRouter) => {
      await secretScanningRouter.register(injectSecretScanningProjectId);
      await secretScanningRouter.register(registerSecretScanningProjectRouter);

      const services = {
        dataSourcesService: domains.secretScanning.dataSourcesService,
        resourcesService: domains.secretScanning.resourcesService,
        scansService: domains.secretScanning.scansService,
        findingsService: domains.secretScanning.findingsService,
        scanConfigService: domains.secretScanning.scanConfigService,
        auditLogRecorderService: domains.auditLogCore.auditLogRecorderService,
        telemetry: domainTelemetryRecorder(() => server.services.telemetry)
      };
      await secretScanningRouter.register(registerSecretScanningRouter, services);
      await secretScanningRouter.register(registerSecretScanningDataSourceRouters, services);
    },
    { prefix: "/secret-scanning" }
  );

  await server.register(registerSecretVersionRouter, { prefix: "/secret-versions" });
};
