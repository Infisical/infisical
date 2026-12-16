import { createFileRoute, linkOptions } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { OrgPermissionActions, OrgPermissionSubjects } from "@app/context";
import { withPermission } from "@app/hoc";
import { ProjectType } from "@app/hooks/api/projects/types";

import { ProjectTemplateV2Page } from "./ProjectTemplateV2Page";

const RouteComponent = withPermission(() => <ProjectTemplateV2Page />, {
  action: OrgPermissionActions.Read,
  subject: OrgPermissionSubjects.ProjectTemplates,
  accessRestrictedMode: "dialog"
});

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/secret-management/product-settings/project-templates-v2/$templateId"
)({
  component: () => (
    <>
      <PageTitle title="Project Template" />
      <RouteComponent />
    </>
  ),
  context: ({ params }) => ({
    productType: ProjectType.SecretManager,
    breadcrumbs: [
      {
        label: "Product Settings",
        link: linkOptions({
          to: "/organizations/$orgId/projects/secret-management/product-settings" as const,
          params: { orgId: params.orgId }
        })
      },
      {
        label: "Project Template"
      }
    ]
  })
});
