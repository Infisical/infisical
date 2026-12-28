import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { InstallationDetailsByIDPage } from "./InstallationDetailsByIDPage";

export const Route = createFileRoute(
  "/organizations/$orgId/cert-manager/discovery/installations/$installationId"
)({
  component: InstallationDetailsByIDPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
