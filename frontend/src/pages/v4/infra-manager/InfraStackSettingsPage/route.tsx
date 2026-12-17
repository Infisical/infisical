import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraStackSettingsPage } from "./InfraStackSettingsPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/settings"
)({
  staticData: { readiness: "full" },
  component: InfraStackSettingsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
