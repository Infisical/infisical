import { createFileRoute, redirect } from "@tanstack/react-router";

// A project's home used to be its overview. The stack list replaced it, and each stack has its own overview.
export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout/overview"
)({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/organizations/$orgId/projects/infra-management/$projectId/stacks",
      params
    });
  }
});
