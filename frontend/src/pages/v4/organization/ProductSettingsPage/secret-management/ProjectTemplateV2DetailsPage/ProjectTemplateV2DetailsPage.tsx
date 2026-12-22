import { useParams } from "@tanstack/react-router";

import { orgHref } from "../../../../links";
import { TemplateV2Detail } from "../../components/template-v2-detail";

export const ProjectTemplateV2DetailsPage = () => {
  const { orgId, templateId } = useParams({
    from: "/organizations/$orgId/projects/secret-management/product-settings/project-templates-v2/$templateId"
  });
  const back = orgHref(orgId, "/projects/secret-management/product-settings");
  return (
    <TemplateV2Detail
      templateId={templateId}
      links={{
        back,
        backLabel: "Product settings",
        template: `${back}/project-templates-v2/${templateId}`
      }}
    />
  );
};
