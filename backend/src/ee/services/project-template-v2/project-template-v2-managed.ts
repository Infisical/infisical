import { Knex } from "knex";

import { ManagedResourceType, TManagedResourceCheck } from "@app/domains/lib/managed-resources";
import { BadRequestError } from "@app/lib/errors";

import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";

const MANAGED_NOUN: Record<ManagedResourceType, string> = {
  [ManagedResourceType.Environment]: "This environment",
  [ManagedResourceType.Role]: "This role",
  [ManagedResourceType.Membership]: "This member's project access",
  [ManagedResourceType.Identity]: "This machine identity"
};

// Template-managed resources are read-only in the project: only the template changes them, through an apply.
export const assertNotTemplateManaged = async (
  projectTemplateV2DAL: Pick<TProjectTemplateV2DALFactory, "findManagingTemplates">,
  { projectId, resourceType, resourceIds }: TManagedResourceCheck,
  tx?: Knex
) => {
  if (!resourceIds.length) return;
  const [managed] = await projectTemplateV2DAL.findManagingTemplates({ projectId, resourceType, resourceIds }, tx);
  if (managed)
    throw new BadRequestError({
      message: `${MANAGED_NOUN[resourceType]} is managed by project template "${managed.templateName}". Change it in the template, then apply the template.`
    });
};
