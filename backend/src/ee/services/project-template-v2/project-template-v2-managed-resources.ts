import { BadRequestError } from "@app/lib/errors";

import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import { ProjectTemplateV2ResourceType } from "./project-template-v2-types";

export type TProjectTemplateV2ManagedResources = ReturnType<typeof projectTemplateV2ManagedResourcesFactory>;

const NOUNS: Record<ProjectTemplateV2ResourceType, [string, string]> = {
  [ProjectTemplateV2ResourceType.Environment]: ["environment", "environments"],
  [ProjectTemplateV2ResourceType.Role]: ["role", "roles"],
  [ProjectTemplateV2ResourceType.Membership]: ["membership", "memberships"],
  [ProjectTemplateV2ResourceType.Identity]: ["machine identity", "machine identities"]
};

// Depends on the DAL alone: domains take it as a dependency, and they're built before the services.
export const projectTemplateV2ManagedResourcesFactory = ({
  projectTemplateV2DAL
}: {
  projectTemplateV2DAL: Pick<TProjectTemplateV2DALFactory, "findManagedResourceIds" | "findProjectLink">;
}) => {
  // What a linked project's template created is read-only in the project, for every actor: only the template changes it.
  const assertNotManaged = async ({
    projectId,
    resourceType,
    resourceIds
  }: {
    projectId: string;
    resourceType: `${ProjectTemplateV2ResourceType}`;
    resourceIds: string[];
  }) => {
    const type = resourceType as ProjectTemplateV2ResourceType;
    const managed = await projectTemplateV2DAL.findManagedResourceIds({ projectId, resourceType: type, resourceIds });
    if (!managed.length) return;

    const link = await projectTemplateV2DAL.findProjectLink(projectId);
    const [singular, plural] = NOUNS[type];
    const subject = resourceIds.length > 1 ? `Some of these ${plural} are` : `This ${singular} is`;
    throw new BadRequestError({
      message: `${subject} managed by the project template "${link?.templateName ?? "unknown"}", so it can't be changed in this project. Change it in the template instead.`,
      details: { managedResourceIds: managed }
    });
  };

  return { assertNotManaged };
};
