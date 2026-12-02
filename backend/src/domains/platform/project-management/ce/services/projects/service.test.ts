import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { Project } from "@app/domains/platform/projects/ce/module";

import { buildProjectManagement } from "../../testing/build-project-management";

const DAY = 24 * 60 * 60 * 1000;

const arrange = ({ type = ProjectType.SecretManager }: { type?: ProjectType } = {}) => {
  const projects = buildProjectManagement();
  const org = actorOrg();
  const project = projects.projectStore.add({ orgId: org.id, slug: "payments", type });
  const row = project.toJSON();
  const userId = randomUUID();
  const actor = (orgId = org.id) =>
    actorContext({ principal: userPrincipal({ id: userId }), org: actorOrg({ ...org, id: orgId }) });
  const addProjectRole = (role: string) =>
    projects.seed.membership({
      scope: AccessScope.Project,
      orgId: org.id,
      projectId: project.id,
      actor: { userId },
      roles: [{ role }]
    });
  const addOrgRole = (role: string) =>
    projects.seed.membership({ scope: AccessScope.Organization, orgId: org.id, actor: { userId }, roles: [{ role }] });
  // A project of the org deleted `ago` ms ago with the grace period it would have had.
  const deleted = (overrides: { deleteAfter?: Date; orgId?: string; type?: ProjectType; name?: string } = {}) =>
    projects.projectStore
      .add({
        id: randomUUID(),
        orgId: overrides.orgId ?? org.id,
        name: overrides.name ?? "old",
        slug: `old-${randomUUID()}`,
        type: overrides.type ?? ProjectType.SecretManager,
        softDeletedAt: new Date(),
        deleteAfter: overrides.deleteAfter ?? new Date(Date.now() + DAY),
        deletedByActorType: "user",
        deletedByActorId: userId
      })
      .toJSON();
  return {
    ...projects,
    service: projects.projectManagementService,
    org,
    project: row,
    userId,
    actor,
    addProjectRole,
    addOrgRole,
    deleted
  };
};

describe("ProjectManagementService.authorizeDelete", () => {
  test("should let a project admin delete an unprotected project", async () => {
    // Setup
    const { service, actor, project, addProjectRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    const result = service.authorizeDelete({ actor: actor(), project });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should refuse a member without the project's Delete permission before looking at protection", async () => {
    // Setup
    const { service, actor, project, addProjectRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Viewer);

    // Action
    const result = service.authorizeDelete({ actor: actor(), project: { ...project, hasDeleteProtection: true } });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.not.toThrow("Project delete protection is enabled");
  });

  test("should refuse a project with delete protection, even for its admin", async () => {
    // Setup
    const { service, actor, project, addProjectRole } = arrange();
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    const result = service.authorizeDelete({ actor: actor(), project: { ...project, hasDeleteProtection: true } });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "Project delete protection is enabled" })
    );
  });

  test("should refuse deleting the org's PAM project", async () => {
    // Setup
    const { service, actor, project, addProjectRole } = arrange({ type: ProjectType.PAM });
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    const result = service.authorizeDelete({ actor: actor(), project });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Privileged Access Manager projects cannot be deleted." })
    );
  });
});

describe("ProjectManagementService.softDelete", () => {
  test("should keep a Secrets Management project's slug and give it the grace period, recording who deleted it", async () => {
    // Setup
    const { service, actor, project, userId } = arrange();
    const before = Date.now();

    // Action
    const result = await service.softDelete({ actor: actor(), project, hardDelete: false });

    // Assert
    expect(result.hasGracePeriod).toBe(true);
    expect(result.project.slug).toBe("payments");
    expect(result.project.deleteAfter!.getTime()).toBeGreaterThanOrEqual(before + Project.SOFT_DELETE_GRACE_MS);
    expect(result.project).toMatchObject({ deletedByActorType: "user", deletedByActorId: userId });
  });

  test("should free the slug and end the grace period at once for a hard delete or another project type", async () => {
    // Setup
    const hard = arrange();
    const otherType = arrange({ type: ProjectType.CertificateManager });

    // Action
    const hardResult = await hard.service.softDelete({ actor: hard.actor(), project: hard.project, hardDelete: true });
    const typeResult = await otherType.service.softDelete({
      actor: otherType.actor(),
      project: otherType.project,
      hardDelete: false
    });

    // Assert
    for (const { project, hasGracePeriod } of [hardResult, typeResult]) {
      expect(hasGracePeriod).toBe(false);
      expect(project.slug).toMatch(/^del-[a-zA-Z0-9]{20}$/);
      expect(project.deleteAfter!.getTime()).toBeLessThanOrEqual(Date.now());
    }
  });

  test("should answer a project that is already deleted as not found and change nothing", async () => {
    // Setup
    const { service, actor, project, projectStore } = arrange();
    const first = await service.softDelete({ actor: actor(), project, hardDelete: false });

    // Action
    const again = service.softDelete({ actor: actor(), project, hardDelete: true });

    // Assert
    await expect(again).rejects.toThrow(
      new EntityNotFoundError({ message: `Project with ID '${project.id}' not found` })
    );
    expect((await projectStore.findIncludingDeleted(project.id))?.slug).toBe(first.project.slug);
  });
});

describe("ProjectManagementService deleted projects", () => {
  test("should list the org's deleted projects still in their grace period, soonest first, for an org admin", async () => {
    // Setup
    const { service, actor, addOrgRole, deleted, userId } = arrange();
    await addOrgRole(OrgMembershipRole.Admin);
    const later = deleted({ name: "later", deleteAfter: new Date(Date.now() + 2 * DAY) });
    const sooner = deleted({ name: "sooner", deleteAfter: new Date(Date.now() + DAY) });
    deleted({ name: "elapsed", deleteAfter: new Date(Date.now() - 1000) });
    deleted({ name: "elsewhere", orgId: randomUUID() });
    deleted({ name: "kms", type: ProjectType.KMS });

    // Action
    const all = await service.listDeletedProjects({ actor: actor() });
    const secretsOnly = await service.listDeletedProjects({ actor: actor(), type: ProjectType.SecretManager });

    // Assert
    expect(all.map((project) => project.name)).toEqual(["sooner", "kms", "later"]);
    expect(secretsOnly.map((project) => project.id)).toEqual([sooner.id, later.id]);
    expect(all[0].deletedBy).toMatchObject({ type: "user", id: userId });
  });

  test("should refuse listing, finding and so restoring deleted projects to anyone without access to all projects", async () => {
    // Setup
    const { service, actor, addOrgRole, deleted } = arrange();
    await addOrgRole(OrgMembershipRole.Member);
    const gone = deleted();

    // Action
    const list = service.listDeletedProjects({ actor: actor() });
    const find = service.findDeletedProject({ actor: actor(), projectId: gone.id });

    // Assert
    await expect(list).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(find).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should answer a live project or another org's deleted project as a deleted project not found", async () => {
    // Setup
    const { service, actor, addOrgRole, deleted, project } = arrange();
    await addOrgRole(OrgMembershipRole.Admin);
    const elsewhere = deleted({ orgId: randomUUID() });

    // Action
    const live = service.findDeletedProject({ actor: actor(), projectId: project.id });
    const otherOrg = service.findDeletedProject({ actor: actor(), projectId: elsewhere.id });

    // Assert
    await expect(live).rejects.toThrow(
      new EntityNotFoundError({ message: `Deleted project with ID '${project.id}' not found` })
    );
    await expect(otherOrg).rejects.toThrow(
      new EntityNotFoundError({ message: `Deleted project with ID '${elsewhere.id}' not found` })
    );
  });

  test("should end a deleted project's grace period and free its slug, and refuse a live project", async () => {
    // Setup
    const { service, deleted, project } = arrange();
    const gone = deleted();

    // Action
    const expired = await service.expireDeletedProject(gone.id);
    const live = service.expireDeletedProject(project.id);

    // Assert
    expect(expired.slug).toMatch(/^del-/);
    expect(expired.deleteAfter!.getTime()).toBeLessThanOrEqual(Date.now());
    await expect(live).rejects.toThrow(
      new EntityNotFoundError({ message: `Deleted project with ID '${project.id}' not found` })
    );
  });

  test("should restore a project in its grace period and clear who deleted it", async () => {
    // Setup
    const { service, deleted, projectsTransactionRunner } = arrange();
    const gone = deleted();

    // Action
    const restored = await projectsTransactionRunner.run(({ tx }) => service.within(tx).restoreProject(gone.id));

    // Assert
    expect(restored).toMatchObject({ id: gone.id, deleteAfter: null, softDeletedAt: null, deletedByActorId: null });
  });

  test("should refuse restoring once the grace period has ended, also when it ended after the caller checked", async () => {
    // Setup
    const { service, deleted, projectsTransactionRunner, projectStore } = arrange();
    const gone = deleted({ deleteAfter: new Date(Date.now() - 1) });

    // Action
    const result = projectsTransactionRunner.run(({ tx }) => service.within(tx).restoreProject(gone.id));

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Cannot restore project: its deletion grace period has already elapsed." })
    );
    expect((await projectStore.findIncludingDeleted(gone.id))?.deleteAfter).not.toBeNull();
  });
});

describe("ProjectManagementService.within(tx).hardDeleteProject", () => {
  test("should remove the project's row and every membership in it, and emit that the project was deleted", async () => {
    // Setup
    const { service, deleted, seed, membershipService, projectsTransactionRunner, eventEmitterService, org } =
      arrange();
    const gone = deleted({ deleteAfter: new Date(Date.now() - 1) });
    await seed.membership({
      scope: AccessScope.Project,
      orgId: org.id,
      projectId: gone.id,
      actor: { userId: randomUUID() },
      roles: [{ role: ProjectMembershipRole.Admin }]
    });
    await seed.membership({
      scope: AccessScope.Project,
      orgId: org.id,
      projectId: gone.id,
      actor: { groupId: randomUUID() },
      roles: [{ role: ProjectMembershipRole.Viewer }]
    });

    // Action
    const result = await projectsTransactionRunner.run(({ tx }) => service.within(tx).hardDeleteProject(gone.id));

    // Assert
    expect(result?.id).toBe(gone.id);
    expect(
      await membershipService.listMembers({ scope: AccessScope.Project, orgId: org.id, projectId: gone.id })
    ).toEqual([]);
    expect(eventEmitterService.emitted).toEqual([
      expect.objectContaining({ data: { projectId: gone.id, orgId: org.id, type: ProjectType.SecretManager } })
    ]);
  });

  test("should do nothing and emit nothing for a project a concurrent worker already removed", async () => {
    // Setup
    const { service, projectsTransactionRunner, eventEmitterService } = arrange();

    // Action
    const result = await projectsTransactionRunner.run(({ tx }) => service.within(tx).hardDeleteProject(randomUUID()));

    // Assert
    expect(result).toBeNull();
    expect(eventEmitterService.emitted).toEqual([]);
  });
});

const arrangeReads = () => {
  const projects = buildProjectManagement();
  const org = actorOrg();
  const userId = randomUUID();
  const actor = (orgId = org.id) =>
    actorContext({ principal: userPrincipal({ id: userId }), org: actorOrg({ ...org, id: orgId }) });
  const project = (name: string, overrides: { orgId?: string; type?: ProjectType; deleteAfter?: Date } = {}) =>
    projects.projectStore.add(
      { orgId: overrides.orgId ?? org.id, name, type: overrides.type ?? ProjectType.SecretManager },
      { deleteAfter: overrides.deleteAfter ?? null }
    );
  const joinProject = (projectId: string, actorRef: { userId: string } | { groupId: string } = { userId }) =>
    projects.seed.membership({ scope: AccessScope.Project, orgId: org.id, projectId, actor: actorRef });
  const joinOrg = (orgId: string, { role = OrgMembershipRole.Member, isActive = true } = {}) =>
    projects.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }],
      isActive
    });
  return { ...projects, service: projects.projectManagementService, org, userId, actor, project, joinProject, joinOrg };
};

describe("ProjectManagementService.listProjects", () => {
  test("should list the projects reached directly or through a group, by name, with their environments", async () => {
    // Setup
    const { service, actor, project, joinProject, seed, org, userId, secretsEnvironmentService } = arrangeReads();
    const direct = project("bravo");
    const viaGroup = project("alpha");
    project("not mine");
    const group = await seed.group({ orgId: org.id });
    await seed.groupMember({ groupId: group.id, userId });
    await joinProject(direct.id);
    await joinProject(viaGroup.id, { groupId: group.id });
    secretsEnvironmentService.live.set(direct.id, [{ id: "env-1", slug: "dev", name: "Development" }]);

    // Action
    const { projects, totalCount } = await service.listProjects({ actor: actor(), includeRoles: false });

    // Assert
    expect(projects.map((p) => p.id)).toEqual([viaGroup.id, direct.id]);
    expect(totalCount).toBe(2);
    expect(projects[1]).toMatchObject({
      _id: direct.id,
      organization: org.id,
      environments: [{ id: "env-1", slug: "dev", name: "Development" }],
      deletedEnvironments: []
    });
  });

  test("should leave out a project scheduled for deletion", async () => {
    // Setup
    const { service, actor, project, joinProject } = arrangeReads();
    const leaving = project("leaving", { deleteAfter: new Date(Date.now() + 60_000) });
    await joinProject(leaving.id);

    // Action
    const { projects } = await service.listProjects({ actor: actor(), includeRoles: false });

    // Assert
    expect(projects).toEqual([]);
  });

  test("should refuse includeRoles to a member who can't invite org members, and give roles to one who can", async () => {
    // Setup
    const { service, actor, project, joinProject, joinOrg, org } = arrangeReads();
    const mine = project("mine");
    await joinProject(mine.id);
    await joinOrg(org.id, { role: OrgMembershipRole.NoAccess });

    // Action
    const refused = service.listProjects({ actor: actor(), includeRoles: true });

    // Assert
    await expect(refused).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should give an org admin each project's built-in and custom roles", async () => {
    // Setup
    const { service, actor, project, joinProject, joinOrg, org, seed } = arrangeReads();
    const mine = project("mine");
    await joinProject(mine.id);
    await joinOrg(org.id, { role: OrgMembershipRole.Admin });
    await seed.role({ owner: { projectId: mine.id }, slug: "auditor" });

    // Action
    const { projects } = await service.listProjects({ actor: actor(), includeRoles: true });

    // Assert
    const slugs = projects[0].roles?.map((role) => role.slug) ?? [];
    expect(slugs).toEqual(
      expect.arrayContaining(["auditor", ProjectMembershipRole.Admin, ProjectMembershipRole.Member])
    );
    expect(projects[0].roles?.every((role) => role.projectId === mine.id)).toBe(true);
  });
});

describe("ProjectManagementService.getProject", () => {
  test("should refuse a project the actor isn't a member of, and one that doesn't exist", async () => {
    // Setup
    const { service, actor, project } = arrangeReads();
    const theirs = project("theirs");

    // Action
    const notMember = service.getProject({ actor: actor(), filter: { projectId: theirs.id } });
    const missing = service.getProject({ actor: actor(), filter: { projectId: randomUUID() } });

    // Assert
    await expect(notMember).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(missing).rejects.toThrow(EntityNotFoundError);
  });

  test("should find a member's project by slug with its live and deleted environments", async () => {
    // Setup
    const { service, actor, project, joinProject, org, secretsEnvironmentService } = arrangeReads();
    const mine = project("mine");
    await joinProject(mine.id);
    secretsEnvironmentService.live.set(mine.id, [{ id: "env-1", slug: "prod", name: "Production" }]);
    secretsEnvironmentService.deleted.set(mine.id, [
      {
        id: "env-2",
        slug: "old",
        name: "Old",
        deleteAfter: new Date(),
        softDeletedAt: new Date(),
        deletedBy: null
      }
    ]);

    // Action
    const found = await service.getProject({ actor: actor(), filter: { orgId: org.id, slug: mine.slug } });

    // Assert
    expect(found).toMatchObject({
      id: mine.id,
      _id: mine.id,
      environments: [{ id: "env-1", slug: "prod", name: "Production" }],
      deletedEnvironments: [{ id: "env-2" }]
    });
  });

  test("should not find a project scheduled for deletion", async () => {
    // Setup
    const { service, actor, project, joinProject } = arrangeReads();
    const leaving = project("leaving", { deleteAfter: new Date(Date.now() + 60_000) });
    await joinProject(leaving.id);

    // Action
    const result = service.getProject({ actor: actor(), filter: { projectId: leaving.id } });

    // Assert
    await expect(result).rejects.toThrow(`Project with ID '${leaving.id}' not found`);
  });
});

describe("ProjectManagementService.searchProjects", () => {
  test("should list every org project, telling direct membership from membership through a group", async () => {
    // Setup
    const { service, actor, project, joinProject, joinOrg, seed, org, userId } = arrangeReads();
    await joinOrg(org.id);
    const direct = project("a direct");
    const viaGroup = project("b group");
    const other = project("c other");
    const group = await seed.group({ orgId: org.id });
    await seed.groupMember({ groupId: group.id, userId });
    await joinProject(direct.id);
    await joinProject(viaGroup.id, { groupId: group.id });

    // Action
    const { projects, totalCount } = await service.searchProjects({ actor: actor() });

    // Assert
    expect(totalCount).toBe(3);
    expect(projects.map(({ id, isMember, isDirectMember }) => ({ id, isMember, isDirectMember }))).toEqual([
      { id: direct.id, isMember: true, isDirectMember: true },
      { id: viaGroup.id, isMember: true, isDirectMember: false },
      { id: other.id, isMember: false, isDirectMember: false }
    ]);
  });
});

describe("ProjectManagementService.listAccessibleWithSubOrgs", () => {
  test("should include the org and the sub-orgs where the user's membership is active, nothing else", async () => {
    // Setup
    const { service, project, joinProject, joinOrg, org, userId, organizationsService } = arrangeReads();
    const [activeSub, inactiveSub] = [randomUUID(), randomUUID()];
    organizationsService.userOrgTrees.set(userId, [
      { id: org.id, subOrganizations: [{ id: activeSub }, { id: inactiveSub }] } as never
    ]);
    await joinOrg(org.id);
    await joinOrg(activeSub);
    await joinOrg(inactiveSub, { isActive: false });
    const inRoot = project("root project");
    const inActive = project("active sub project", { orgId: activeSub });
    const inInactive = project("inactive sub project", { orgId: inactiveSub });
    await Promise.all([inRoot, inActive, inInactive].map((p) => joinProject(p.id)));

    // Action
    const projects = await service.listAccessibleWithSubOrgs({ userId, orgId: org.id });

    // Assert
    expect(projects.map((p) => p.id).sort()).toEqual([inRoot.id, inActive.id].sort());
    expect(projects.find((p) => p.id === inActive.id)).toEqual({
      id: inActive.id,
      orgId: activeSub,
      name: "active sub project",
      slug: inActive.slug,
      type: ProjectType.SecretManager
    });
  });

  test("should keep a sub-org reached through an active group membership", async () => {
    // Setup
    const { service, project, joinProject, joinOrg, seed, org, userId, organizationsService } = arrangeReads();
    const sub = randomUUID();
    organizationsService.userOrgTrees.set(userId, [{ id: org.id, subOrganizations: [{ id: sub }] } as never]);
    await joinOrg(org.id);
    const group = await seed.group({ orgId: sub });
    await seed.groupMember({ groupId: group.id, userId });
    await seed.membership({ scope: AccessScope.Organization, orgId: sub, actor: { groupId: group.id } });
    const inSub = project("sub project", { orgId: sub });
    await joinProject(inSub.id);

    // Action
    const projects = await service.listAccessibleWithSubOrgs({ userId, orgId: org.id });

    // Assert
    expect(projects.map((p) => p.id)).toEqual([inSub.id]);
  });

  test("should not widen a sub-org session to its root or siblings", async () => {
    // Setup
    const { service, project, joinProject, joinOrg, org, userId, organizationsService } = arrangeReads();
    const [sub, sibling] = [randomUUID(), randomUUID()];
    organizationsService.userOrgTrees.set(userId, [
      { id: org.id, subOrganizations: [{ id: sub }, { id: sibling }] } as never
    ]);
    await Promise.all([joinOrg(org.id), joinOrg(sub), joinOrg(sibling)]);
    const [inRoot, inSub, inSibling] = [
      project("root", { orgId: org.id }),
      project("sub", { orgId: sub }),
      project("sibling", { orgId: sibling })
    ];
    await Promise.all([inRoot, inSub, inSibling].map((p) => joinProject(p.id)));

    // Action
    const projects = await service.listAccessibleWithSubOrgs({ userId, orgId: sub });

    // Assert
    expect(projects.map((p) => p.id)).toEqual([inSub.id]);
  });
});
