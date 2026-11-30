import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorRef } from "@app/domains/platform/access-control/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { buildProjectManagement } from "../../testing/build-project-management";

const arrange = async ({ orgRole = OrgMembershipRole.Admin }: { orgRole?: string } = {}) => {
  const projects = buildProjectManagement();
  const org = actorOrg();
  const project = projects.projectStore.add({ orgId: org.id, name: "Payments", type: ProjectType.SecretManager });
  const userId = randomUUID();
  await projects.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId },
    roles: [{ role: orgRole }]
  });
  const actor = () => actorContext({ principal: userPrincipal({ id: userId }), org });
  const projectRoles = async () => {
    const membership = await projects.membershipService.getMember(
      { scope: AccessScope.Project, orgId: org.id, projectId: project.id },
      ActorRef.user(userId)
    );
    return membership?.roles.map((role) => role.role) ?? null;
  };
  return { ...projects, service: projects.projectMembershipService, org, project, userId, actor, projectRoles };
};

describe("ProjectMembershipService.grantAdminAccessAsOrgAdmin", () => {
  test("should make an org admin who isn't a member the project's admin, as a new member", async () => {
    // Setup
    const { service, actor, project, projectRoles } = await arrange();

    // Action
    const result = await service.grantAdminAccessAsOrgAdmin({ actor: actor(), projectId: project.id });

    // Assert
    expect(result.isNewMember).toBe(true);
    expect(result.project).toEqual({ id: project.id, name: "Payments", orgId: project.orgId });
    expect(await projectRoles()).toEqual([ProjectMembershipRole.Admin]);
  });

  test("should replace an existing member's roles with admin and not report a new member", async () => {
    // Setup
    const { service, actor, project, projectRoles, seed, org, userId } = await arrange();
    await seed.membership({
      scope: AccessScope.Project,
      orgId: org.id,
      projectId: project.id,
      actor: { userId },
      roles: [{ role: ProjectMembershipRole.Viewer }, { role: ProjectMembershipRole.Member }]
    });

    // Action
    const result = await service.grantAdminAccessAsOrgAdmin({ actor: actor(), projectId: project.id });

    // Assert
    expect(result.isNewMember).toBe(false);
    expect(await projectRoles()).toEqual([ProjectMembershipRole.Admin]);
  });

  test("should refuse an org member without access to all projects and grant nothing", async () => {
    // Setup
    const { service, actor, project, projectRoles } = await arrange({ orgRole: OrgMembershipRole.Member });

    // Action
    const result = service.grantAdminAccessAsOrgAdmin({ actor: actor(), projectId: project.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await projectRoles()).toBeNull();
  });

  test("should answer another org's project or a deleted one as not found", async () => {
    // Setup
    const { service, actor, projectStore } = await arrange();
    const elsewhere = projectStore.add({ orgId: randomUUID() });
    const deleted = projectStore.add({ orgId: actor().org.id }, { deleteAfter: new Date(Date.now() + 1000) });

    // Action
    const otherOrg = service.grantAdminAccessAsOrgAdmin({ actor: actor(), projectId: elsewhere.id });
    const gone = service.grantAdminAccessAsOrgAdmin({ actor: actor(), projectId: deleted.id });

    // Assert
    await expect(otherOrg).rejects.toThrow(
      new EntityNotFoundError({ message: `Project with ID '${elsewhere.id}' not found` })
    );
    await expect(gone).rejects.toThrow(
      new EntityNotFoundError({ message: `Project with ID '${deleted.id}' not found` })
    );
  });

  test("should refuse an org admin whose org membership was deactivated meanwhile, even one already in the project", async () => {
    // Setup
    const { service, actor, project, projectRoles, seed, org, userId, membershipService } = await arrange();
    await seed.membership({
      scope: AccessScope.Project,
      orgId: org.id,
      projectId: project.id,
      actor: { userId },
      roles: [{ role: ProjectMembershipRole.Viewer }]
    });
    const orgMembership = await membershipService.getMember(
      { scope: AccessScope.Organization, orgId: org.id },
      ActorRef.user(userId)
    );
    // Permission is read before the transaction; the org access recheck happens under the lock.
    const permissionFirst = actor();
    await membershipService.changeMembership({ membershipId: orgMembership!.id, isActive: false });

    // Action
    const result = service.grantAdminAccessAsOrgAdmin({ actor: permissionFirst, projectId: project.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: `'${userId}' is no longer an active member of this organization, so access was not granted.`
      })
    );
    expect(await projectRoles()).toEqual([ProjectMembershipRole.Viewer]);
  });
});

describe("ProjectMembershipService.listOrgProjects", () => {
  test("should list the org's live projects by name with the total, for an org admin who is in none of them", async () => {
    // Setup
    const { service, actor, projectStore, org } = await arrange();
    projectStore.add({ orgId: org.id, name: "Auth" });
    projectStore.add({ orgId: org.id, name: "Billing", type: ProjectType.KMS });
    projectStore.add({ orgId: org.id, name: "Gone" }, { deleteAfter: new Date(Date.now() + 1000) });
    projectStore.add({ orgId: randomUUID(), name: "Elsewhere" });

    // Action
    const firstPage = await service.listOrgProjects({ actor: actor(), limit: 2, offset: 0 });
    const searched = await service.listOrgProjects({ actor: actor(), search: "ill" });

    // Assert
    expect(firstPage.projects.map((project) => project.name)).toEqual(["Auth", "Billing"]);
    expect(firstPage.count).toBe(3);
    expect(searched.projects.map((project) => project.name)).toEqual(["Billing"]);
  });

  test("should refuse an org member without access to all projects", async () => {
    // Setup
    const { service, actor } = await arrange({ orgRole: OrgMembershipRole.Member });

    // Action
    const result = service.listOrgProjects({ actor: actor() });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});
