import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraStacksPage } from "./InfraStacksPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/stacks/"
)({
  staticData: { readiness: "full" },
  component: InfraStacksPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
