import { createFileRoute } from "@tanstack/react-router";

import { InfraSettingsPage } from "./InfraSettingsPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/settings"
)({
  component: InfraSettingsPage,
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Settings" }] };
  }
});
