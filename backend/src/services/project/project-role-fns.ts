import { TProjects } from "@app/db/schemas";
import { Plan, PlanFeature } from "@app/domains/platform/license/ce/module";
import { getPredefinedProjectRoles } from "@app/domains/platform/project-management/ce/module";
import { isCustomProjectRole } from "@app/domains/platform/projects/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { TRoleDALFactory } from "../role/role-dal";

export const getDefaultProjectMembershipRoleForUpdateProject = async ({
  membershipRoleSlug,
  project,
  roleDAL,
  plan
}: {
  membershipRoleSlug: string;
  project: Pick<TProjects, "id" | "type">;
  roleDAL: Pick<TRoleDALFactory, "find">;
  plan: Pick<Plan, "has">;
}) => {
  if (isCustomProjectRole(membershipRoleSlug)) {
    if (!plan.has(PlanFeature.Rbac))
      throw new BadRequestError({
        message:
          "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default project membership role."
      });

    const [customRole] = await roleDAL.find({ slug: membershipRoleSlug, projectId: project.id });
    if (!customRole) {
      throw new NotFoundError({ message: `Project role with slug '${membershipRoleSlug}' not found` });
    }

    return customRole.id;
  }

  const isListedBuiltInRole = getPredefinedProjectRoles({ projectId: project.id, projectType: project.type }).some(
    (role) => role.slug === membershipRoleSlug
  );
  if (!isListedBuiltInRole) {
    throw new BadRequestError({ message: `Role '${membershipRoleSlug}' cannot be set as the project's default role.` });
  }

  return membershipRoleSlug;
};

export const getDefaultProjectMembershipRoleSlug = async ({
  project,
  roleDAL
}: {
  project: Pick<TProjects, "id" | "defaultMembershipRole">;
  roleDAL: Pick<TRoleDALFactory, "find">;
}) => {
  const { defaultMembershipRole } = project;
  if (!isCustomProjectRole(defaultMembershipRole)) return defaultMembershipRole;

  const [customRole] = await roleDAL.find({ id: defaultMembershipRole, projectId: project.id });
  if (!customRole) {
    throw new NotFoundError({
      message:
        "The project's default role no longer exists. Set a new default role under Access Control > Roles, or choose a role for the new member."
    });
  }
  return customRole.slug;
};
