import { createFileRoute } from "@tanstack/react-router";

import { InfraStacksPage } from "./InfraStacksPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/stacks/"
)({
  component: InfraStacksPage,
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Stacks" }] };
  }
});
