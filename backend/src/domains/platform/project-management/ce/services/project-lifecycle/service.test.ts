import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { PROJECT_SOFT_DELETE_GRACE_MS } from "@app/domains/platform/projects/ce/module";

import { buildProjectManagement } from "../../testing/build-project-management";

const DAY = 24 * 60 * 60 * 1000;

const arrange = ({ type = ProjectType.SecretManager }: { type?: ProjectType } = {}) => {
  const projects = buildProjectManagement();
  const org = actorOrg();
  const project = projects.projectStore.add({ orgId: org.id, type });
  const row = projects.projectLifecycleStore.add({
    id: project.id,
    orgId: org.id,
    name: project.name,
    slug: "payments",
    type
  });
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
    projects.projectLifecycleStore.add({
      id: randomUUID(),
      orgId: overrides.orgId ?? org.id,
      name: overrides.name ?? "old",
      slug: `old-${randomUUID()}`,
      type: overrides.type ?? ProjectType.SecretManager,
      softDeletedAt: new Date(),
      deleteAfter: overrides.deleteAfter ?? new Date(Date.now() + DAY),
      deletedByActorType: "user",
      deletedByActorId: userId
    });
  return {
    ...projects,
    service: projects.projectLifecycleService,
    org,
    project: row,
    userId,
    actor,
    addProjectRole,
    addOrgRole,
    deleted
  };
};

describe("ProjectLifecycleService.authorizeDelete", () => {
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

describe("ProjectLifecycleService.softDelete", () => {
  test("should keep a Secrets Management project's slug and give it the grace period, recording who deleted it", async () => {
    // Setup
    const { service, actor, project, userId } = arrange();
    const before = Date.now();

    // Action
    const result = await service.softDelete({ actor: actor(), project, hardDelete: false });

    // Assert
    expect(result.hasGracePeriod).toBe(true);
    expect(result.project.slug).toBe("payments");
    expect(result.project.deleteAfter!.getTime()).toBeGreaterThanOrEqual(before + PROJECT_SOFT_DELETE_GRACE_MS);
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
    const { service, actor, project, projectLifecycleStore } = arrange();
    const first = await service.softDelete({ actor: actor(), project, hardDelete: false });

    // Action
    const again = service.softDelete({ actor: actor(), project, hardDelete: true });

    // Assert
    await expect(again).rejects.toThrow(
      new EntityNotFoundError({ message: `Project with ID '${project.id}' not found` })
    );
    expect((await projectLifecycleStore.findIncludingDeleted(project.id))?.slug).toBe(first.project.slug);
  });
});

describe("ProjectLifecycleService deleted projects", () => {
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
    const { service, deleted, projectsTransactionRunner, projectLifecycleStore } = arrange();
    const gone = deleted({ deleteAfter: new Date(Date.now() - 1) });

    // Action
    const result = projectsTransactionRunner.run(({ tx }) => service.within(tx).restoreProject(gone.id));

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Cannot restore project: its deletion grace period has already elapsed." })
    );
    expect((await projectLifecycleStore.findIncludingDeleted(gone.id))?.deleteAfter).not.toBeNull();
  });
});

describe("ProjectLifecycleService.within(tx).hardDeleteProject", () => {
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
