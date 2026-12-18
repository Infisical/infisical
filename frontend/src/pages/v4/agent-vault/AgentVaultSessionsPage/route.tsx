import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { agentVaultCreateIntentSearchParams } from "@app/hooks/useAgentVaultCreateIntent";
import { agentVaultSheetSearchParams } from "@app/hooks/useAgentVaultSheetState";

import { AgentVaultSessionsPage } from "./AgentVaultSessionsPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/agent-vault/$projectId/sessions"
)({
  staticData: {
    readiness: "full"
  },
  component: AgentVaultSessionsPage,
  validateSearch: zodValidator(
    agentVaultSheetSearchParams
      .merge(agentVaultCreateIntentSearchParams)
      .extend({
        // The list's filters, so other pages can link to it already filtered.
        connection: z.string().optional().catch(undefined),
        identity: z.string().optional().catch(undefined),
        service: z.string().optional().catch(undefined)
      })
  ),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
