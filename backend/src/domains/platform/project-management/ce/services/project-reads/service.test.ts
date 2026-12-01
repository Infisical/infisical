import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { buildProjectManagement } from "../../testing/build-project-management";

const arrange = () => {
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
  return { ...projects, service: projects.projectReadsService, org, userId, actor, project, joinProject, joinOrg };
};

describe("ProjectReadsService.listProjects", () => {
  test("should list the projects reached directly or through a group, by name, with their environments", async () => {
    // Setup
    const { service, actor, project, joinProject, seed, org, userId, secretsEnvironmentService } = arrange();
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
    const { service, actor, project, joinProject } = arrange();
    const leaving = project("leaving", { deleteAfter: new Date(Date.now() + 60_000) });
    await joinProject(leaving.id);

    // Action
    const { projects } = await service.listProjects({ actor: actor(), includeRoles: false });

    // Assert
    expect(projects).toEqual([]);
  });

  test("should refuse includeRoles to a member who can't invite org members, and give roles to one who can", async () => {
    // Setup
    const { service, actor, project, joinProject, joinOrg, org } = arrange();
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
    const { service, actor, project, joinProject, joinOrg, org, seed } = arrange();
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

describe("ProjectReadsService.getProject", () => {
  test("should refuse a project the actor isn't a member of, and one that doesn't exist", async () => {
    // Setup
    const { service, actor, project } = arrange();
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
    const { service, actor, project, joinProject, org, secretsEnvironmentService } = arrange();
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
    const { service, actor, project, joinProject } = arrange();
    const leaving = project("leaving", { deleteAfter: new Date(Date.now() + 60_000) });
    await joinProject(leaving.id);

    // Action
    const result = service.getProject({ actor: actor(), filter: { projectId: leaving.id } });

    // Assert
    await expect(result).rejects.toThrow(`Project with ID '${leaving.id}' not found`);
  });
});

describe("ProjectReadsService.searchProjects", () => {
  test("should list every org project, telling direct membership from membership through a group", async () => {
    // Setup
    const { service, actor, project, joinProject, joinOrg, seed, org, userId } = arrange();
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

describe("ProjectReadsService.listAccessibleWithSubOrgs", () => {
  test("should include the org and the sub-orgs where the user's membership is active, nothing else", async () => {
    // Setup
    const { service, project, joinProject, joinOrg, org, userId, organizationsService } = arrange();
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
    const { service, project, joinProject, joinOrg, seed, org, userId, organizationsService } = arrange();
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
    const { service, project, joinProject, joinOrg, org, userId, organizationsService } = arrange();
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
