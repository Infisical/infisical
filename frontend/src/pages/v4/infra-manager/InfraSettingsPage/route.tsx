import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { InfraSettingsPage } from "./InfraSettingsPage";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/settings"
)({
  staticData: { readiness: "full" },
  component: InfraSettingsPage,
  validateSearch: zodValidator(
    z.object({
      selectedTab: z.string().optional(),
      // Set when the GitHub authorization flow returns with the connection it just created.
      connectionId: z.string().optional(),
      connectionName: z.string().optional()
    })
  ),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
