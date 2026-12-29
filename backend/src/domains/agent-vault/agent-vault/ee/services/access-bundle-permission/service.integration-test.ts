import { randomUUID } from "node:crypto";

import {
  AccessScope,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceType,
  TableName
} from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { FakeActorAuditConfig } from "@app/domains/lib/actor-context/testing/fake-actor-audit-config";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { KnexGrantSeeder } from "@app/domains/platform/access-control/ce/testing/knex-grant-seeder";
import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";
import { agentVaultAccessBundleDALFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-access-bundle-dal";
import { agentVaultServiceDALFactory } from "@app/ee/services/agent-vault-access-bundle/agent-vault-service-dal";
import { agentVaultMemberDALFactory } from "@app/ee/services/agent-vault-member/agent-vault-member-dal";
import { AgentVaultMemberType } from "@app/ee/services/agent-vault/agent-vault-enums";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { AgentVaultProjectRoles } from "../../models/agent-vault-project-roles";
import { AccessBundlePermissionService } from "./service";

describe("AccessBundlePermissionService.getAccessBundlePermission", () => {
  const h = setupIntegration();

  const setup = async () => {
    const org = await h.factories.organization();
    const user = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    const { project } = await h.factories.project({ orgId: org.id, type: ProjectType.AgentVault, environments: [] });
    const seed = new KnexGrantSeeder(h.db);
    const addProjectRole = (role: string, actor: { userId: string } | { groupId: string } = { userId: user.id }) =>
      seed.membership({ scope: AccessScope.Project, orgId: org.id, projectId: project.id, actor, roles: [{ role }] });
    const grant = (
      resourceType: ResourceType,
      resourceId: string,
      actor: { userId: string } | { groupId: string } = { userId: user.id },
      temporaryAccessEndTime?: Date
    ) =>
      seed.membership({
        scope: RESOURCE_SCOPE,
        orgId: org.id,
        projectId: project.id,
        resourceType,
        resourceId,
        actor,
        roles: [{ role: "consumer", temporaryAccessEndTime }]
      });
    const grantBundle = (id: string, actor?: { userId: string } | { groupId: string }) =>
      grant(ResourceType.AgentVaultAccessBundle, id, actor);
    const addGroup = async () => {
      const group = await seed.group({ orgId: org.id });
      await seed.groupMember({ groupId: group.id, userId: user.id });
      return group.id;
    };
    const { actorGrantsService } = accessControlServices(h.db);
    const { projectPermissionService } = buildProjectsModule(h.db, { projectRoles: [new AgentVaultProjectRoles()] });
    const service = new AccessBundlePermissionService(projectPermissionService, actorGrantsService);
    const actor: TActorContext = {
      audit: new FakeActorAuditConfig(),
      principal: {
        type: ActorType.USER,
        id: user.id,
        username: user.username,
        email: null,
        authMethod: AuthMethod.EMAIL,
        isSuperAdmin: false
      },
      org: {
        id: org.id,
        name: org.name,
        rootOrgId: org.id,
        parentOrgId: org.id,
        shouldUseNewPrivilegeSystem: true,
        ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
      }
    };
    const get = () => service.getAccessBundlePermission({ actor, projectId: project.id });
    return { get, addProjectRole, grantBundle, grant, addGroup, projectId: project.id, orgId: org.id, userId: user.id };
  };

  test("should let a member reach its own and its live groups' bundles only", async () => {
    // Setup
    const { get, addProjectRole, grantBundle, addGroup } = await setup();
    await addProjectRole(ProjectMembershipRole.Member);
    const liveGroup = await addGroup();
    const roleLessGroup = await addGroup();
    await addProjectRole(ProjectMembershipRole.Member, { groupId: liveGroup });
    const own = randomUUID();
    const throughGroup = randomUUID();
    await grantBundle(own);
    await grantBundle(throughGroup, { groupId: liveGroup });
    await grantBundle(randomUUID(), { groupId: roleLessGroup });

    // Action
    const reach = await get();

    // Assert
    expect([...(reach.accessBundleIds ?? [])].sort()).toEqual([own, throughGroup].sort());
    expect(
      reach.permission.can({
        action: ProjectPermissionAgentVaultSessionActions.ReadAny,
        subject: ProjectPermissionSub.AgentVaultSessions
      })
    ).toBe(false);
  });

  test("should let an admin reach every bundle and read any session", async () => {
    // Setup
    const { get, addProjectRole } = await setup();
    await addProjectRole(ProjectMembershipRole.Admin);

    // Action
    const reach = await get();

    // Assert
    expect(reach.accessBundleIds).toBeNull();
    expect(
      reach.permission.can({
        action: ProjectPermissionAgentVaultSessionActions.ReadAny,
        subject: ProjectPermissionSub.AgentVaultSessions
      })
    ).toBe(true);
  });

  test("expiry removes direct access and updates both member lists and counts while a standing group path survives", async () => {
    const { get, addProjectRole, grantBundle, grant, addGroup, projectId, orgId, userId } = await setup();
    await addProjectRole(ProjectMembershipRole.Member);
    const groupId = await addGroup();
    await addProjectRole(ProjectMembershipRole.Member, { groupId });
    const [{ id: bundleId }] = await h
      .db(TableName.AgentVaultAccessBundle)
      .insert({ projectId, name: "on-call" })
      .returning("id");
    const [{ id: serviceId }] = await h
      .db(TableName.AgentVaultService)
      .insert({
        projectId,
        name: "runbook",
        hostPattern: "runbook.example.com",
        credentialType: "passthrough",
        credentialConfig: {}
      })
      .returning("id");
    await h.db(TableName.AgentVaultAccessBundleService).insert({ accessBundleId: bundleId, serviceId });
    const expiresAt = new Date(Date.now() + 60_000);
    await grant(ResourceType.AgentVaultService, serviceId, { userId }, expiresAt);
    await grant(ResourceType.AgentVaultAccessBundle, bundleId, { userId }, expiresAt);
    await grantBundle(bundleId, { groupId });

    const bundles = agentVaultAccessBundleDALFactory(h.db);
    const services = agentVaultServiceDALFactory(h.db);
    const members = agentVaultMemberDALFactory(h.db);
    const page = { projectId, orgId, limit: 20, offset: 0 };
    const direct = { resourceType: ResourceType.AgentVaultService, resourceId: serviceId };
    const bundle = { resourceType: ResourceType.AgentVaultAccessBundle, resourceId: bundleId };
    const available = () =>
      members.findProductMembers({
        ...page,
        actorTypes: [AgentVaultMemberType.User],
        excludeGrantOn: direct
      });
    const readCounts = () => services.countAccessForServices(projectId, [serviceId]);

    expect(await get()).toMatchObject({ accessBundleIds: [bundleId], grantedServiceIds: [serviceId] });
    expect(await bundles.findMembers({ ...page, ...direct })).toMatchObject({
      totalCount: 1,
      members: [{ id: userId, expiresAt }]
    });
    expect(await bundles.findMembers({ ...page, ...bundle })).toMatchObject({ totalCount: 2 });
    expect((await readCounts()).get(serviceId)).toEqual({ users: 1, groups: 1, machineIdentities: 0 });
    expect(await available()).toMatchObject({ totalCount: 0 });
    expect(await members.findLiveResourceGrants(projectId, direct.resourceType, [serviceId], new Date())).toMatchObject(
      [{ actorUserId: userId }]
    );

    vi.setSystemTime(expiresAt);
    try {
      expect(await get()).toMatchObject({ accessBundleIds: [bundleId], grantedServiceIds: [] });
      expect(await bundles.findMembers({ ...page, ...direct })).toEqual({ totalCount: 0, members: [] });
      expect(await members.findLiveResourceGrants(projectId, direct.resourceType, [serviceId], expiresAt)).toEqual([]);
      expect(await members.findLiveResourceGrants(projectId, bundle.resourceType, [bundleId], expiresAt)).toMatchObject(
        [{ actorGroupId: groupId }]
      );
      const remaining = await bundles.findMembers({ ...page, ...bundle });
      expect(remaining).toMatchObject({ totalCount: 1, members: [{ id: groupId }] });
      expect(remaining.members[0]).not.toHaveProperty("expiresAt");
      expect((await services.countGrantsForServices(projectId, [serviceId])).has(serviceId)).toBe(false);
      expect((await readCounts()).get(serviceId)).toEqual({ users: 0, groups: 1, machineIdentities: 0 });
      expect(await available()).toMatchObject({ totalCount: 1, members: [{ id: userId }] });
    } finally {
      vi.useRealTimers();
    }
  });
});
