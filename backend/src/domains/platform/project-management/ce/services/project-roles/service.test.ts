import { randomUUID } from "node:crypto";

import { AccessScope, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { buildProjectManagement } from "../../testing/build-project-management";
import { ProjectRoleService } from "./service";

const readSecrets = [{ subject: ProjectPermissionSub.Secrets, action: ["read"] }];

const arrange = async ({
  role = ProjectMembershipRole.Admin,
  rbac = true,
  type = ProjectType.SecretManager
}: { role?: string; rbac?: boolean; type?: ProjectType } = {}) => {
  const projects = buildProjectManagement();
  const org = actorOrg();
  projects.licenseService.setPlan(org.id, { rbac });
  const project = projects.projectStore.add({ orgId: org.id, type });
  const userId = randomUUID();
  await projects.seed.membership({ scope: AccessScope.Organization, orgId: org.id, actor: { userId } });
  await projects.seed.membership({
    scope: AccessScope.Project,
    orgId: org.id,
    projectId: project.id,
    actor: { userId },
    roles: [{ role }]
  });
  const service = new ProjectRoleService(
    projects.projectPermissionService,
    projects.licenseService,
    projects.roleService,
    projects.projectsService
  );
  const actor = () => actorContext({ principal: userPrincipal({ id: userId }), org });
  return { ...projects, service, org, project, actor };
};

describe("ProjectRoleService", () => {
  test("should create a custom role the project then lists after its built-in roles", async () => {
    // Setup
    const { service, actor, project } = await arrange();

    // Action
    const created = await service.createRole({
      actor: actor(),
      projectId: project.id,
      slug: "reader",
      name: "Reader",
      rules: readSecrets
    });
    const listed = await service.listRoles({ actor: actor(), projectId: project.id });

    // Assert
    expect(created).toMatchObject({ slug: "reader", name: "Reader", projectId: project.id });
    expect(created.permissions).toEqual([expect.objectContaining(readSecrets[0])]);
    expect(listed.map((role) => role.slug)).toEqual(["admin", "member", "viewer", "no-access", "reader"]);
  });

  test("should refuse a custom role without the plan's RBAC and store nothing", async () => {
    // Setup
    const { service, actor, project, roleService } = await arrange({ rbac: false });

    // Action
    const result = service.createRole({
      actor: actor(),
      projectId: project.id,
      slug: "reader",
      name: "Reader",
      rules: readSecrets
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles."
      })
    );
    expect(await roleService.listRoles({ projectId: project.id })).toEqual([]);
  });

  test("should refuse a member who may not manage roles before checking the plan", async () => {
    // Setup
    const { service, actor, project } = await arrange({ role: ProjectMembershipRole.Viewer, rbac: false });

    // Action
    const result = service.createRole({
      actor: actor(),
      projectId: project.id,
      slug: "reader",
      name: "Reader",
      rules: readSecrets
    });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should refuse a slug the project already uses", async () => {
    // Setup
    const { service, actor, project } = await arrange();
    const input = { actor: actor(), projectId: project.id, slug: "reader", name: "Reader", rules: readSecrets };
    await service.createRole(input);

    // Action
    const result = service.createRole(input);

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Role with reader already exists" }));
  });

  test("should update and delete a role only within its own project", async () => {
    // Setup
    const { service, actor, project, projectStore, org, seed } = await arrange();
    const other = projectStore.add({ orgId: org.id });
    await seed.membership({
      scope: AccessScope.Project,
      orgId: org.id,
      projectId: other.id,
      actor: { userId: actor().principal.id },
      roles: [{ role: ProjectMembershipRole.Admin }]
    });
    const role = await service.createRole({
      actor: actor(),
      projectId: project.id,
      slug: "reader",
      name: "Reader",
      rules: readSecrets
    });

    // Action
    const elsewhere = service.updateRole({
      actor: actor(),
      projectId: other.id,
      roleId: role.id,
      changes: { name: "X" }
    });
    const renamed = await service.updateRole({
      actor: actor(),
      projectId: project.id,
      roleId: role.id,
      changes: { name: "Secret reader" }
    });
    const deleted = await service.deleteRole({ actor: actor(), projectId: project.id, roleId: role.id });

    // Assert
    await expect(elsewhere).rejects.toThrow(new EntityNotFoundError({ message: `Role with ${role.id} not found` }));
    expect(renamed.name).toBe("Secret reader");
    expect(deleted).toMatchObject({ id: role.id, name: "Secret reader" });
    expect(await service.listRoles({ actor: actor(), projectId: project.id })).toHaveLength(4);
  });

  test("should refuse to delete the project's default role and keep it", async () => {
    // Setup
    const { service, actor, project, projectStore } = await arrange();
    const role = await service.createRole({
      actor: actor(),
      projectId: project.id,
      slug: "reader",
      name: "Reader",
      rules: readSecrets
    });
    projectStore.add({ ...project.toJSON(), defaultMembershipRole: role.id });

    // Action
    const result = service.deleteRole({ actor: actor(), projectId: project.id, roleId: role.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "This role is the project's default role. Set a different default role before deleting it."
      })
    );
    expect((await service.listRoles({ actor: actor(), projectId: project.id })).map((r) => r.slug)).toContain("reader");
  });

  test("should answer a built-in slug from the project type's roles and an unknown one with a 400", async () => {
    // Setup
    const { service, actor, project } = await arrange();

    // Action
    const admin = await service.getRoleBySlug({ actor: actor(), projectId: project.id, slug: "admin" });
    const missingBuiltIn = service.getRoleBySlug({ actor: actor(), projectId: project.id, slug: "custom" });
    const missingCustom = service.getRoleBySlug({ actor: actor(), projectId: project.id, slug: "nobody" });

    // Assert
    expect(admin).toMatchObject({ slug: "admin", projectId: project.id });
    await expect(missingBuiltIn).rejects.toThrow(
      new RuleViolationError({ message: "Role with slug custom not found" })
    );
    await expect(missingCustom).rejects.toThrow(
      new EntityNotFoundError({ message: "Role with slug nobody not found" })
    );
  });

  test("should find a custom role by id only in a project of the actor's org", async () => {
    // Setup
    const { service, actor, project, projectStore, seed } = await arrange();
    const role = await service.createRole({
      actor: actor(),
      projectId: project.id,
      slug: "reader",
      name: "Reader",
      rules: readSecrets
    });
    const foreign = projectStore.add({ orgId: randomUUID() });
    const foreignRole = await seed.role({ owner: { projectId: foreign.id }, slug: "foreign", permissions: [] });

    // Action
    const found = await service.getRoleById({ actor: actor(), roleId: role.id });
    const result = service.getRoleById({ actor: actor(), roleId: foreignRole.id });

    // Assert
    expect(found).toMatchObject({ id: role.id, projectId: project.id });
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Role with id ${foreignRole.id} not found` })
    );
  });
});
