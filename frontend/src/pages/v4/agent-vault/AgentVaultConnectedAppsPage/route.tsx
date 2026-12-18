import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AgentVaultConnectedAppsPage } from "./AgentVaultConnectedAppsPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/agent-vault/$projectId/connected-apps"
)({
  staticData: { readiness: "full" },
  component: AgentVaultConnectedAppsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
