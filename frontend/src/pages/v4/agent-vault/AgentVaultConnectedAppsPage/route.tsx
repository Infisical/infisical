import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { agentVaultResourceViewSearchParams } from "@app/helpers/agentVaultResourceView";
import { agentVaultConnectionSheetSearchParams } from "@app/hooks/useAgentVaultSheetState";

import { AgentVaultConnectedAppsPage } from "./AgentVaultConnectedAppsPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/agents"
)({
  component: AgentVaultConnectedAppsPage,
  validateSearch: zodValidator(
    agentVaultResourceViewSearchParams.merge(agentVaultConnectionSheetSearchParams).extend({
      connect: z.enum(["mcp", "token"]).optional().catch(undefined),
      // The list's filters, so other pages can link to it already filtered.
      identity: z.string().optional().catch(undefined),
      service: z.string().optional().catch(undefined),
      skill: z.string().optional().catch(undefined),
      through: z.enum(["app", "token"]).optional().catch(undefined),
      lastUsed: z.string().optional().catch(undefined),
      status: z.string().optional().catch(undefined),
      q: z.string().optional().catch(undefined),
      // The list narrowed to these agents' tokens, and one token inside an agent's panel.
      agent: z.string().optional().catch(undefined),
      tokenId: z.string().uuid().optional().catch(undefined),
      // Links shared before the panel moved to ?connectionId=.
      token: z.string().optional().catch(undefined),
      app: z.string().optional().catch(undefined)
    })
  ),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
