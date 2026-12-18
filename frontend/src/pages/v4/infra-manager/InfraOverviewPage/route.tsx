import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraOverviewPage } from "./InfraOverviewPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/overview"
)({
  staticData: { readiness: "full" },
  component: InfraOverviewPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
