import { createFileRoute } from "@tanstack/react-router";

import { InfraStatePage } from "./InfraStatePage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/stacks/$stackId/state"
)({
  component: InfraStatePage,
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "State" }] };
  }
});
