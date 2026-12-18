import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AgentVaultHooksRedirect } from "./AgentVaultHooksRedirect";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/agent-vault/$projectId/hooks"
)({
  staticData: { readiness: "full" },
  component: AgentVaultHooksRedirect,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
