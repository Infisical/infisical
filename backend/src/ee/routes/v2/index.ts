import {
  registerSecretRotationV2Router,
  SECRET_ROTATION_REGISTER_ROUTER_MAP
} from "@app/ee/routes/v2/secret-rotation-v2-routers";
import {
  registerSecretScanningV2Router,
  SECRET_SCANNING_REGISTER_ROUTER_MAP
} from "@app/ee/routes/v2/secret-scanning-v2-routers";
import { withRoutePrefix } from "@app/server/lib/with-route-prefix";
import { injectSecretScanningProjectId } from "@app/server/plugins/inject-secret-scanning-project-id";

import { registerProjectTemplateLinkRouter } from "./project-template-link-router";
import { registerProjectTemplateV2Router } from "./project-template-router";
import { registerSecretApprovalPolicyRouter } from "./secret-approval-policy-router";
import { registerSecretVersionRouter } from "./secret-version-router";

export const registerV2EERoutes = async (server: FastifyZodProvider) => {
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
    async (secretScanningV2Router) => {
      await secretScanningV2Router.register(injectSecretScanningProjectId);

      // register generic secret scanning endpoints
      await secretScanningV2Router.register(registerSecretScanningV2Router);

      // register service-specific secret scanning endpoints (gitlab/github, etc.)
      for await (const [type, router] of Object.entries(SECRET_SCANNING_REGISTER_ROUTER_MAP)) {
        await router(withRoutePrefix(secretScanningV2Router, `/data-sources/${type}`));
      }
    },
    { prefix: "/secret-scanning" }
  );

  await server.register(registerSecretVersionRouter, { prefix: "/secret-versions" });

  await server.register(registerProjectTemplateV2Router, { prefix: "/project-templates" });
  await server.register(registerProjectTemplateLinkRouter, { prefix: "/projects" });
};
