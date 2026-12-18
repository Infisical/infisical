import { createFileRoute, redirect } from "@tanstack/react-router";

// Hooks are managed from the Services page, which opens its Manage Hooks dialog for links to the retired Hooks page.
export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/agent-vault/$projectId/_agent-vault-layout/hooks"
)({
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/organizations/$orgId/projects/agent-vault/$projectId/services",
      params: { orgId: params.orgId, projectId: params.projectId },
      search: { manageHooks: true },
      replace: true
    });
  }
});
