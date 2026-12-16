import { createFileRoute } from "@tanstack/react-router";

import { InfraOverviewPage } from "./InfraOverviewPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/stacks/$stackId/overview"
)({
  component: InfraOverviewPage,
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Overview" }] };
  }
});
