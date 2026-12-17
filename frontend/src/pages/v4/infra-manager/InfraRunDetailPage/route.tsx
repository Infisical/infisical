import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraRunDetailPage } from "./InfraRunDetailPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/$runId"
)({
  staticData: { readiness: "full" },
  component: InfraRunDetailPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
