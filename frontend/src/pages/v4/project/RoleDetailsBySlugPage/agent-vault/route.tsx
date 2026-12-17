import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { RoleDetailsBySlugPage } from "../RoleDetailsBySlugPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/roles/$roleSlug"
)({
  component: RoleDetailsBySlugPage,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
