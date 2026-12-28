import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { SecretManagerIndexRedirect } from "./SecretManagerIndexRedirect";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/secret-management/$projectId/"
)({
  component: SecretManagerIndexRedirect,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
