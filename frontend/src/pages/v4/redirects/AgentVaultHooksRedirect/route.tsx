import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AgentVaultHooksRedirect } from "./AgentVaultHooksRedirect";

export const Route = createFileRoute("/organizations/$orgId/projects/agent-vault/$projectId/hooks")(
  {
    component: AgentVaultHooksRedirect,
    errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
  }
);
