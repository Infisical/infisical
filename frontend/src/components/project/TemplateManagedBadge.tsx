import { type ReactNode, useCallback } from "react";
import { LayoutTemplate } from "lucide-react";

import { Badge, Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import {
  ProjectTemplateV2ManagedResourceType,
  useListProjectTemplateV2ManagedResources
} from "@app/hooks/api/projectTemplatesV2";

export const templateManagedMessage = (templateName: string) =>
  `Managed by project template "${templateName}". Change it in the template, then apply the template.`;

// Resources a project template manages are read-only in the project. Returns the managing template's name, if any.
export const useTemplateManagedResources = (projectId: string) => {
  const { data } = useListProjectTemplateV2ManagedResources(projectId, {
    enabled: Boolean(projectId)
  });
  return useCallback(
    (resourceType: ProjectTemplateV2ManagedResourceType, resourceId: string) =>
      data?.find(
        (resource) => resource.resourceType === resourceType && resource.resourceId === resourceId
      )?.templateName,
    [data]
  );
};

export const TemplateManagedBadge = ({ templateName }: { templateName: string }) => (
  <Tooltip>
    <TooltipTrigger asChild data-row-interactive>
      <Badge variant="neutral">
        <LayoutTemplate />
        Template
      </Badge>
    </TooltipTrigger>
    <TooltipContent className="max-w-xs">{templateManagedMessage(templateName)}</TooltipContent>
  </Tooltip>
);

// Explains why the wrapped control is disabled. Renders the control alone when nothing manages the resource.
export const TemplateManagedTooltip = ({
  templateName,
  children
}: {
  templateName?: string;
  children: ReactNode;
}) =>
  templateName ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <div>{children}</div>
      </TooltipTrigger>
      <TooltipContent side="left" className="max-w-xs">
        {templateManagedMessage(templateName)}
      </TooltipContent>
    </Tooltip>
  ) : (
    children
  );
