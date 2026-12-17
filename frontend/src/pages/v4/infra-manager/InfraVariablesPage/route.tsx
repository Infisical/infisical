import { createFileRoute } from "@tanstack/react-router";

import { SharedVariablesRedirect } from "./SharedVariablesRedirect";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/variables"
)({
  staticData: { readiness: "full" },
  component: SharedVariablesRedirect
});
