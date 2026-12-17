import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraManagerIndexRedirect } from "./InfraManagerIndexRedirect";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/"
)({
  staticData: { readiness: "full" },
  component: InfraManagerIndexRedirect,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
