import { createFileRoute } from "@tanstack/react-router";

import { InfraStackSettingsPage } from "./InfraStackSettingsPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/stacks/$stackId/settings"
)({
  component: InfraStackSettingsPage,
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Settings" }] };
  }
});
