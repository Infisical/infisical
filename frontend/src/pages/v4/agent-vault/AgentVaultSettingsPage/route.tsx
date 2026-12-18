import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { agentVaultHookSheetSearchParams } from "@app/hooks/useAgentVaultSheetState";

import { AgentVaultSettingsPage } from "./AgentVaultSettingsPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/agent-vault/$projectId/settings"
)({
  staticData: { readiness: "full" },
  component: AgentVaultSettingsPage,
  validateSearch: zodValidator(
    z
      .object({ selectedTab: z.string().catch("tab-project-general") })
      .merge(agentVaultHookSheetSearchParams)
  ),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
