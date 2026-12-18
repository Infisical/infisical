import { createFileRoute } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { InfraSettingsPage } from "./InfraSettingsPage";

const SETTINGS_TABS = [
  "general",
  "execution",
  "version-control",
  "cloud-credentials",
  "shared-variables"
] as const;

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/settings"
)({
  component: InfraSettingsPage,
  // Set when the GitHub authorization flow returns with the connection it just created.
  validateSearch: zodValidator(
    z.object({
      connectionId: z.string().optional(),
      connectionName: z.string().optional(),
      // The v4 UI names its tabs tab-execution, tab-version-control and tab-project-general, and its "classic UI"
      // link carries that value here.
      selectedTab: z
        .string()
        .optional()
        .transform((tab) =>
          SETTINGS_TABS.find((known) => known === tab?.replace(/^tab-(project-)?/, ""))
        )
    })
  ),
  beforeLoad: ({ context }) => {
    return { breadcrumbs: [...context.breadcrumbs, { label: "Settings" }] };
  }
});
