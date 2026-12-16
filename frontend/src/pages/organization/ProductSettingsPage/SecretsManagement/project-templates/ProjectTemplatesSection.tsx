import { linkOptions } from "@tanstack/react-router";

import { useOrganization } from "@app/context";
import { ProjectType } from "@app/hooks/api/projects/types";
import { TProjectTemplate } from "@app/hooks/api/projectTemplates";

import { ProjectTemplatesV2Section } from "../../project-templates-v2/ProjectTemplatesV2Section";
import { ProjectTemplatesSection as ProjectTemplatesSectionBase } from "../../project-templates/ProjectTemplatesSection";

export const ProjectTemplatesSection = () => {
  const { currentOrg } = useOrganization();

  const getTemplateLink = (template: TProjectTemplate) =>
    linkOptions({
      to: "/organizations/$orgId/projects/secret-management/product-settings/project-templates/$templateId" as const,
      params: {
        orgId: currentOrg.id,
        templateId: template.id
      }
    });

  return (
    <>
      <ProjectTemplatesV2Section
        projectType={ProjectType.SecretManager}
        getTemplateLink={(templateId) =>
          linkOptions({
            to: "/organizations/$orgId/projects/secret-management/product-settings/project-templates-v2/$templateId" as const,
            params: { orgId: currentOrg.id, templateId }
          })
        }
      />
      <ProjectTemplatesSectionBase
        projectType={ProjectType.SecretManager}
        getTemplateLink={getTemplateLink}
      />
    </>
  );
};
