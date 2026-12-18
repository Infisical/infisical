import { useCallback } from "react";
import { Badge } from "@infisical/cipher/ui/badge";

import {
  ProjectTemplateV2ManagedResourceType,
  type TProjectTemplateV2ManagedResource
} from "@app/hooks/api/projectTemplatesV2/types";

import { useV4Adapter } from "../../data/adapters";

export const templateManagedReason = (templateName: string) =>
  `Managed by project template "${templateName}". Change it in the template, then apply the template.`;

// A disabledReason for a control the template's management blocks, or none when nothing manages the resource.
export const managedReason = (templateName?: string) =>
  templateName ? templateManagedReason(templateName) : undefined;

// Resources a project template manages are read-only in the project. Returns the managing template's name, if any.
export const useTemplateManagedLookup = (resources?: TProjectTemplateV2ManagedResource[]) =>
  useCallback(
    (resourceType: ProjectTemplateV2ManagedResourceType, resourceId: string) =>
      resources?.find(
        (resource) => resource.resourceType === resourceType && resource.resourceId === resourceId
      )?.templateName,
    [resources]
  );

// For an access page: the template managing a membership, or a project-owned identity, in this project.
export const useProjectTemplateManaged = (projectId: string) => {
  const lookup = useTemplateManagedLookup(
    useV4Adapter("access").useTemplateManagedResources(projectId).data
  );
  return useCallback(
    ({ membershipId, identityId }: { membershipId?: string; identityId?: string }) =>
      (membershipId && lookup(ProjectTemplateV2ManagedResourceType.Membership, membershipId)) ||
      (identityId && lookup(ProjectTemplateV2ManagedResourceType.Identity, identityId)) ||
      undefined,
    [lookup]
  );
};

export const TemplateManagedBadge = ({ templateName }: { templateName: string }) => (
  <Badge reason={templateManagedReason(templateName)} tone="soft">
    Template
  </Badge>
);
