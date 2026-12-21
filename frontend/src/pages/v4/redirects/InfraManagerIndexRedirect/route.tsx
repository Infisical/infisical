import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InfraManagerIndexRedirect } from "./InfraManagerIndexRedirect";

export const Route = createFileRoute("/organizations/$orgId/projects/infra-management/$projectId/")(
  {
    component: InfraManagerIndexRedirect,
    errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
  }
);
