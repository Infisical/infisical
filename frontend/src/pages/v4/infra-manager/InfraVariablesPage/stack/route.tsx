import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraVariablesPage } from "../InfraVariablesPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/variables"
)({
  staticData: { readiness: "full" },
  component: InfraVariablesPage,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
