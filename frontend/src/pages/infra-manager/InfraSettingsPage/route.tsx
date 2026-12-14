import { createFileRoute } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { InfraSettingsPage } from "./InfraSettingsPage";

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/settings"
)({
  component: InfraSettingsPage,
  // Set when the GitHub authorization flow returns with the connection it just created.
  validateSearch: zodValidator(
    z.object({
      connectionId: z.string().optional(),
      connectionName: z.string().optional(),
      selectedTab: z.enum(["execution", "version-control", "general"]).optional()
    })
  ),
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Settings" }] };
  }
});
