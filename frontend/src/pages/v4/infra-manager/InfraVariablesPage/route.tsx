import { createFileRoute } from "@tanstack/react-router";

import { SharedVariablesRedirect } from "./SharedVariablesRedirect";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/infra-management/$projectId/variables"
)({
  component: SharedVariablesRedirect
});
