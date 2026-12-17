import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AgentVaultConnectedAppsPage } from "./AgentVaultConnectedAppsPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/connected-apps"
)({
  component: AgentVaultConnectedAppsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
