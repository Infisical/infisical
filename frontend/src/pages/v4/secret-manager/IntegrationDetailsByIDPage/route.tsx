import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { IntegrationDetailsByIDPage } from "./IntegrationDetailsByIDPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/secret-management/$projectId/integrations/$integrationId"
)({
  component: IntegrationDetailsByIDPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
