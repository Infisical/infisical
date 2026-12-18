import { createFileRoute, redirect } from "@tanstack/react-router";

// Shared variables used to have their own page. They are a settings tab now.
export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/variables"
)({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/organizations/$orgId/projects/infra-management/$projectId/settings",
      params,
      search: { selectedTab: "shared-variables" }
    });
  }
});
