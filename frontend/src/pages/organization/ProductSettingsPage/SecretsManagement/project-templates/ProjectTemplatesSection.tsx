import { linkOptions } from "@tanstack/react-router";

import { useOrganization } from "@app/context";

import { ProjectTemplatesV2Section } from "../../project-templates-v2/ProjectTemplatesV2Section";

export const ProjectTemplatesSection = () => {
  const { currentOrg } = useOrganization();

  return (
    <ProjectTemplatesV2Section
      getTemplateLink={(templateId) =>
        linkOptions({
          to: "/organizations/$orgId/projects/secret-management/product-settings/project-templates-v2/$templateId" as const,
          params: { orgId: currentOrg.id, templateId }
        })
      }
      getLegacyTemplateLink={(templateId) =>
        linkOptions({
          to: "/organizations/$orgId/projects/secret-management/product-settings/project-templates/$templateId" as const,
          params: { orgId: currentOrg.id, templateId }
        })
      }
    />
  );
};
