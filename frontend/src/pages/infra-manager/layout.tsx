import { createFileRoute, notFound, Outlet } from "@tanstack/react-router";

import { projectKeys } from "@app/hooks/api";
import { fetchProjectById } from "@app/hooks/api/projects/queries";
import { ProjectType } from "@app/hooks/api/projects/types";
import { fetchUserProjectPermissions, roleQueryKeys } from "@app/hooks/api/roles/queries";

const InfraManagerLayout = () => (
  <div className="flex h-full w-full flex-col overflow-x-hidden">
    <div className="flex-1 overflow-x-hidden overflow-y-auto px-12 pt-10 pb-4">
      <Outlet />
    </div>
  </div>
);

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/infra-management/$projectId/_infra-manager-layout"
)({
  component: InfraManagerLayout,
  beforeLoad: async ({ params, context }) => {
    const [project] = await Promise.all([
      context.queryClient.ensureQueryData({
        queryKey: projectKeys.getProjectById(params.projectId),
        queryFn: () => fetchProjectById(params.projectId)
      }),
      context.queryClient.ensureQueryData({
        queryKey: roleQueryKeys.getUserProjectPermissions({ projectId: params.projectId }),
        queryFn: () => fetchUserProjectPermissions({ projectId: params.projectId })
      })
    ]);

    if (project.type !== ProjectType.InfraManager) throw notFound();

    return { project, productType: ProjectType.InfraManager, breadcrumbs: [] };
  }
});
