import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraStatePage } from "./InfraStatePage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/state"
)({
  staticData: { readiness: "full" },
  component: InfraStatePage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
