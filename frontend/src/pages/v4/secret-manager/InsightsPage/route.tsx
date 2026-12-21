import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InsightsPage } from "./InsightsPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/secret-management/$projectId/insights"
)({
  component: InsightsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
