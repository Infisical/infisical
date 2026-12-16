import { createFileRoute, redirect } from "@tanstack/react-router";

// Shared variables used to have their own page. They are a settings tab now.
export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/infra-management/$projectId/variables"
)({
  staticData: { readiness: "full" },
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/v4/organizations/$orgId/projects/infra-management/$projectId/settings",
      params,
      search: { selectedTab: "tab-shared-variables" }
    });
  }
});
