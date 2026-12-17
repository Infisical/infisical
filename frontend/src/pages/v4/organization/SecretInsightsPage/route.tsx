import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { SecretInsightsPage } from "./SecretInsightsPage";

export const Route = createFileRoute("/organizations/$orgId/projects/secret-management/insights")({
  component: SecretInsightsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
