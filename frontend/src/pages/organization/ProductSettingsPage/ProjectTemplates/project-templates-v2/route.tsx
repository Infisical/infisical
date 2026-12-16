import { createFileRoute, linkOptions, redirect } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { OrgPermissionActions, OrgPermissionSubjects } from "@app/context";
import { hasProjectTemplates, urlSlugToProjectType } from "@app/helpers/project";
import { withPermission } from "@app/hoc";
import { ProjectType } from "@app/hooks/api/projects/types";

import { ProjectTemplateV2Page } from "./ProjectTemplateV2Page";

const RouteComponent = withPermission(() => <ProjectTemplateV2Page />, {
  action: OrgPermissionActions.Read,
  subject: OrgPermissionSubjects.ProjectTemplates,
  accessRestrictedMode: "dialog"
});

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/product-settings/$type/project-templates-v2/$templateId"
)({
  component: () => (
    <>
      <PageTitle title="Project Template" />
      <RouteComponent />
    </>
  ),
  context: ({ params }) => ({
    productType: urlSlugToProjectType(params.type) ?? undefined,
    breadcrumbs: [
      {
        label: "Product Settings",
        link: linkOptions({
          to: "/organizations/$orgId/projects/product-settings/$type" as const,
          params: { orgId: params.orgId, type: params.type }
        })
      },
      {
        label: "Project Template"
      }
    ]
  }),
  beforeLoad: ({ params }) => {
    const projectType = urlSlugToProjectType(params.type);
    if (projectType === ProjectType.SecretManager) {
      throw redirect({
        to: "/organizations/$orgId/projects/secret-management/product-settings/project-templates-v2/$templateId",
        params: { orgId: params.orgId, templateId: params.templateId }
      });
    }
    if (!projectType || !hasProjectTemplates(projectType)) {
      throw redirect({
        to: "/organizations/$orgId/projects",
        params: { orgId: params.orgId }
      });
    }
  }
});
