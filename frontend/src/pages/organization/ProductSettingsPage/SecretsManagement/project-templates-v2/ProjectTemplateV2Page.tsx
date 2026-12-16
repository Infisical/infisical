import { useNavigate, useParams } from "@tanstack/react-router";

import { ProjectType } from "@app/hooks/api/projects/types";

import { ProjectTemplateV2Page as ProjectTemplateV2PageBase } from "../../project-templates-v2/ProjectTemplateV2Page";

export const ProjectTemplateV2Page = () => {
  const navigate = useNavigate();
  const { orgId, templateId } = useParams({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/secret-management/product-settings/project-templates-v2/$templateId"
  });

  return (
    <ProjectTemplateV2PageBase
      templateId={templateId}
      projectType={ProjectType.SecretManager}
      onBack={() =>
        navigate({
          to: "/organizations/$orgId/projects/secret-management/product-settings",
          params: { orgId }
        })
      }
    />
  );
};
