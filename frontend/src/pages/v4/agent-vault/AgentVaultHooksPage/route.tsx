import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import { agentVaultCreateIntentSearchParams } from "@app/hooks/useAgentVaultCreateIntent";
import { agentVaultHookSheetSearchParams } from "@app/hooks/useAgentVaultSheetState";

import { AgentVaultHooksPage } from "./AgentVaultHooksPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/agent-vault/$projectId/hooks"
)({
  staticData: {
    readiness: "full"
  },
  component: AgentVaultHooksPage,
  validateSearch: zodValidator(
    agentVaultCreateIntentSearchParams.merge(agentVaultHookSheetSearchParams)
  ),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
