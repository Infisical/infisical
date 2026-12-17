import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraOverviewPage } from "./InfraOverviewPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/infra-management/$projectId/overview"
)({
  component: InfraOverviewPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
