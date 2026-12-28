import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AgentVaultHomePage } from "./AgentVaultHomePage";

export const Route = createFileRoute("/organizations/$orgId/projects/agent-vault/$projectId/home")({
  component: AgentVaultHomePage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
