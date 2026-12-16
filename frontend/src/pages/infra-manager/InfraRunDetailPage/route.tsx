import { createFileRoute } from "@tanstack/react-router";

import { InfraRunDetailPage } from "./InfraRunDetailPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/stacks/$stackId/runs/$runId"
)({
  component: InfraRunDetailPage,
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Runs" }] };
  }
});
