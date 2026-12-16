import { useNavigate, useParams } from "@tanstack/react-router";

import { urlSlugToProjectType } from "@app/helpers/project";
import { ProjectType } from "@app/hooks/api/projects/types";

import { ProjectTemplateV2Page as ProjectTemplateV2PageBase } from "../../project-templates-v2/ProjectTemplateV2Page";

export const ProjectTemplateV2Page = () => {
  const navigate = useNavigate();
  const { orgId, type, templateId } = useParams({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/product-settings/$type/project-templates-v2/$templateId"
  });

  return (
    <ProjectTemplateV2PageBase
      templateId={templateId}
      projectType={urlSlugToProjectType(type) as ProjectType}
      onBack={() =>
        navigate({
          to: "/organizations/$orgId/projects/product-settings/$type",
          params: { orgId, type }
        })
      }
    />
  );
};
