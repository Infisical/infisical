import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Role, TRoleChanges, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  isCustomProjectRole,
  ProjectPermissionActions,
  ProjectPermissionSub,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { UnpackedPermissionSchema } from "@app/lib/casl/permission-schemas";

import { ProjectProductPolicy } from "../../models/project-product-policies";
import { TTemplateManagedResources } from "../dependencies";

export type TProjectRoleView = {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  projectId: string;
  permissions: ReturnType<Role["unpackedRules"]>;
  createdAt: Date;
  updatedAt: Date;
};

// Unpacked, as the API takes it.
export type TProjectRoleRule = { subject?: unknown; action?: unknown; conditions?: unknown; inverted?: boolean };

export type TCreateProjectRoleInput = {
  actor: TActorContext;
  projectId: string;
  slug: string;
  name: string;
  description?: string | null;
  rules: TProjectRoleRule[];
};

export type TUpdateProjectRoleInput = {
  actor: TActorContext;
  projectId: string;
  roleId: string;
  changes: Omit<TRoleChanges, "rules"> & { rules?: TProjectRoleRule[] };
};

export type TProjectRoleService = {
  createRole(input: TCreateProjectRoleInput): Promise<TProjectRoleView>;
  updateRole(input: TUpdateProjectRoleInput): Promise<TProjectRoleView>;
  // Returns the role as it was.
  deleteRole(input: { actor: TActorContext; projectId: string; roleId: string }): Promise<TProjectRoleView>;
  // Built-in roles first (rules as defined), then custom roles by slug.
  listRoles(input: { actor: TActorContext; projectId: string }): Promise<TProjectRoleView[]>;
  getRoleBySlug(input: { actor: TActorContext; projectId: string; slug: string }): Promise<TProjectRoleView>;
  // By id alone, across every project in the actor's org.
  getRoleById(input: { actor: TActorContext; roleId: string }): Promise<TProjectRoleView>;
  // What a project stores as its default role: a built-in role's slug, or a custom role's id. Checks no permission.
  resolveDefaultRole(input: { projectId: string; slug: string }): Promise<string>;
  // The role a member added without one gets. Checks no permission; the add itself is authorized by the caller.
  getDefaultRoleSlug(input: { actor: TActorContext; projectId: string }): Promise<string>;
};

const customView = (role: Role): TProjectRoleView => {
  const { id, name, slug, description, projectId, createdAt, updatedAt } = role.toJSON();
  return {
    id,
    name,
    slug,
    description,
    projectId: projectId as string,
    permissions: role.unpackedRules(),
    createdAt,
    updatedAt
  };
};

const builtInView = (role: ReturnType<ProjectProductPolicy["builtInRoles"]>[number]): TProjectRoleView => ({
  ...role,
  permissions: UnpackedPermissionSchema.array().parse(role.permissions)
});

// Access Control stores the custom roles. Built-in ones depend on the project's type.
export class ProjectRoleService implements TProjectRoleService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly roleService: TRoleService,
    private readonly projectsService: TProjectsService,
    private readonly templateManagedResources: TTemplateManagedResources
  ) {}

  async createRole({ actor, projectId, slug, name, description, rules }: TCreateProjectRoleInput) {
    await this.assertAllowed(actor, projectId, ProjectPermissionActions.Create);
    await this.assertPlanAllowsCustomRoles(
      actor,
      "Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles."
    );
    const limits = await this.licenseService.getResourceLimits(actor.org.id);
    return customView(
      await this.roleService.createRole({
        owner: { projectId },
        name,
        slug,
        description,
        rules,
        countCap:
          limits.max(ResourceLimit.ProjectRolesPerProject) === null
            ? undefined
            : {
                counting: { projectId },
                assertWithin: (used) =>
                  limits.assertWithin({
                    limit: ResourceLimit.ProjectRolesPerProject,
                    used,
                    describe: (max) =>
                      `This project already has the maximum of ${max} custom roles. Delete roles you no longer use before creating another.`
                  })
              }
      })
    );
  }

  async updateRole({ actor, projectId, roleId, changes }: TUpdateProjectRoleInput) {
    await this.assertAllowed(actor, projectId, ProjectPermissionActions.Edit);
    await this.assertPlanAllowsCustomRoles(
      actor,
      "Failed to update custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to update custom roles."
    );
    await this.templateManagedResources.assertNotManaged({ projectId, resourceType: "role", resourceIds: [roleId] });
    return customView(await this.roleService.updateRole({ owner: { projectId }, roleId, changes }));
  }

  async deleteRole({ actor, projectId, roleId }: { actor: TActorContext; projectId: string; roleId: string }) {
    await this.assertAllowed(actor, projectId, ProjectPermissionActions.Delete);
    await this.templateManagedResources.assertNotManaged({ projectId, resourceType: "role", resourceIds: [roleId] });
    // A default set moments ago may not have reached the replica yet.
    const project = await this.projectsService.findProject(projectId, { readFrom: ReadFrom.Primary });
    if (project?.defaultMembershipRole === roleId) {
      throw new RuleViolationError({
        message: "This role is the project's default role. Set a different default role before deleting it."
      });
    }
    return customView(await this.roleService.deleteRole({ owner: { projectId }, roleId }));
  }

  async listRoles({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    await this.assertAllowed(actor, projectId, ProjectPermissionActions.Read);
    const builtIn = await this.builtInRoles(projectId);
    const custom = await this.roleService.listRoles({ projectId });
    return [...builtIn, ...custom.map(customView)];
  }

  async getRoleBySlug({ actor, projectId, slug }: { actor: TActorContext; projectId: string; slug: string }) {
    await this.assertAllowed(actor, projectId, ProjectPermissionActions.Read);
    if (!isCustomProjectRole(slug)) {
      const builtIn = (await this.builtInRoles(projectId)).find((role) => role.slug === slug);
      if (!builtIn) throw new RuleViolationError({ message: `Role with slug ${slug} not found` });
      return builtIn;
    }
    const role = await this.roleService.findRoleBySlug({ projectId }, slug);
    if (!role) throw new EntityNotFoundError({ message: `Role with slug ${slug} not found` });
    return customView(role);
  }

  async getRoleById({ actor, roleId }: { actor: TActorContext; roleId: string }) {
    const notFound = new EntityNotFoundError({ message: `Role with id ${roleId} not found` });
    const role = await this.roleService.findProjectRole(roleId);
    if (!role?.projectId) throw notFound;
    const project = await this.projectsService.findProject(role.projectId);
    if (!project || project.orgId !== actor.org.id) throw notFound;
    await this.assertAllowed(actor, project.id, ProjectPermissionActions.Read);
    return customView(role);
  }

  async resolveDefaultRole({ projectId, slug }: { projectId: string; slug: string }) {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    const productPolicy = ProjectProductPolicy.forType(project.type);
    productPolicy.assertHasDefaultMembershipRole();

    if (!isCustomProjectRole(slug)) {
      if (!productPolicy.builtInRoles(project.id).some((role) => role.slug === slug)) {
        throw new RuleViolationError({ message: `Role '${slug}' cannot be set as the project's default role.` });
      }
      return slug;
    }

    const plan = await this.licenseService.getPlan(project.orgId);
    if (!plan.has(PlanFeature.Rbac)) {
      throw new RuleViolationError({
        message:
          "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default project membership role."
      });
    }
    const role = await this.roleService.findRoleBySlug({ projectId }, slug);
    if (!role) throw new EntityNotFoundError({ message: `Project role with slug '${slug}' not found` });
    return role.id;
  }

  async getDefaultRoleSlug({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    const project = await this.projectsService.findProject(projectId);
    if (!project || project.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    }
    const { defaultMembershipRole } = project;
    if (!isCustomProjectRole(defaultMembershipRole)) return defaultMembershipRole;

    const role = await this.roleService.findRoleById({ projectId }, defaultMembershipRole);
    if (!role) {
      throw new EntityNotFoundError({
        message:
          "The project's default role no longer exists. Set a new default role under Access Control > Roles, or choose a role for the new member."
      });
    }
    return role.slug;
  }

  private async builtInRoles(projectId: string): Promise<TProjectRoleView[]> {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new RuleViolationError({ message: "Project not found" });
    return ProjectProductPolicy.forType(project.type).builtInRoles(project.id).map(builtInView);
  }

  private async assertAllowed(actor: TActorContext, projectId: string, action: ProjectPermissionActions) {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({ action, subject: ProjectPermissionSub.Role });
  }

  private async assertPlanAllowsCustomRoles(actor: TActorContext, refusal: string) {
    const plan = await this.licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.Rbac)) throw new RuleViolationError({ message: refusal });
  }
}
