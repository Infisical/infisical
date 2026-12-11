import { createFileRoute } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import { agentVaultCreateIntentSearchParams } from "@app/hooks/useAgentVaultCreateIntent";

import { AgentVaultMcpGatewaysPage } from "./AgentVaultMcpGatewaysPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/agent-vault/$projectId/_agent-vault-layout/mcp-gateways"
)({
  component: AgentVaultMcpGatewaysPage,
  validateSearch: zodValidator(agentVaultCreateIntentSearchParams),
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "MCP Gateways" }] };
  }
});
