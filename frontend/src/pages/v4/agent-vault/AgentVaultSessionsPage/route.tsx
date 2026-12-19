import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import { agentVaultSheetSearchParams } from "@app/hooks/useAgentVaultSheetState";

import { SessionsRedirect } from "./sessions-redirect";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/sessions"
)({
  component: SessionsRedirect,
  validateSearch: zodValidator(agentVaultSheetSearchParams),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
