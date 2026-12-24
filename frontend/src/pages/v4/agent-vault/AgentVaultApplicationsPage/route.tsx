import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AgentVaultApplicationsPage } from "./AgentVaultApplicationsPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/applications"
)({
  component: AgentVaultApplicationsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
