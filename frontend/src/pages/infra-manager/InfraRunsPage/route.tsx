import { createFileRoute } from "@tanstack/react-router";

import { InfraRunsPage } from "./InfraRunsPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/stacks/$stackId/runs/"
)({
  component: InfraRunsPage,
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Runs" }] };
  }
});
