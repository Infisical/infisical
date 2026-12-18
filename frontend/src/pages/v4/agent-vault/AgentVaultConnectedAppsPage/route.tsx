import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { agentVaultResourceViewSearchParams } from "@app/helpers/agentVaultResourceView";
import { agentVaultConnectionSheetSearchParams } from "@app/hooks/useAgentVaultSheetState";

import { AgentVaultConnectedAppsPage } from "./AgentVaultConnectedAppsPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/agent-vault/$projectId/agent-connections"
)({
  staticData: { readiness: "full" },
  component: AgentVaultConnectedAppsPage,
  validateSearch: zodValidator(
    agentVaultResourceViewSearchParams.merge(agentVaultConnectionSheetSearchParams).extend({
      connect: z.enum(["mcp", "token"]).optional().catch(undefined),
      // Links shared before the panel moved to ?connectionId=.
      token: z.string().optional().catch(undefined),
      app: z.string().optional().catch(undefined)
    })
  ),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
