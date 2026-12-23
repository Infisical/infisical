import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { ProjectAccessControlTabs } from "@app/types/project";

import { v4Path } from "../../links";
import { AgentVaultSettingsPage } from "./AgentVaultSettingsPage";

export const Route = createFileRoute(
  "/organizations/$orgId/projects/agent-vault/$projectId/settings"
)({
  // The admin's Connected apps tab moved to Access control, so links and bookmarks to it still open it.
  beforeLoad: ({ search, params }) => {
    if (search.selectedTab === "tab-connected-apps")
      throw redirect({
        to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/access-management"),
        params,
        search: { selectedTab: ProjectAccessControlTabs.Applications },
        replace: true
      });
  },
  component: AgentVaultSettingsPage,
  validateSearch: zodValidator(z.object({ selectedTab: z.string().catch("tab-project-general") })),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
