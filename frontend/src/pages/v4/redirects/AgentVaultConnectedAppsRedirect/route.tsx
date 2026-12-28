import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AgentVaultConnectedAppsRedirect } from "./AgentVaultConnectedAppsRedirect";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/connected-apps"
)({
  component: AgentVaultConnectedAppsRedirect,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
