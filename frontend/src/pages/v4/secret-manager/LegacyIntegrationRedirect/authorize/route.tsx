import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { LegacyIntegrationAuthorizeRedirect } from "../LegacyIntegrationRedirect";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/secret-management/$projectId/integrations/$provider/authorize"
)({
  component: LegacyIntegrationAuthorizeRedirect,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
