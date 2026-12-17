import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import { agentVaultCreateIntentSearchParams } from "@app/hooks/useAgentVaultCreateIntent";

import { AgentVaultMcpGatewaysPage } from "./AgentVaultMcpGatewaysPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/agent-vault/$projectId/mcp-gateways"
)({
  staticData: {
    readiness: "full"
  },
  component: AgentVaultMcpGatewaysPage,
  validateSearch: zodValidator(agentVaultCreateIntentSearchParams),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
