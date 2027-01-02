import { describe, expect, test, vi } from "vitest";

import { AccessScope, RESOURCE_SCOPE, ResourceType, TemporaryPermissionMode } from "@app/db/schemas";
import { FakeAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/testing/fake-access-bundle-permission-service";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TProjectRule } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { AgentVaultMemberType, AgentVaultResourceRole } from "../agent-vault/agent-vault-enums";
import { agentVaultGrantServiceFactory } from "./agent-vault-grant-service";
import { AgentVaultGrantResource } from "./agent-vault-grant-types";

const PROJECT_ID = "project-1";
const SERVICE = { id: "33333333-3333-4333-8333-333333333333", name: "github" };
const SKILL = { id: "44444444-4444-4444-8444-444444444444", name: "release-notes" };
const USER_ID = "55555555-5555-4555-8555-555555555555";

const ctx = {
  principal: { type: ActorType.USER, id: "admin-1", authMethod: null },
  org: { id: "org-1" }
} as unknown as TActorContext;

const adminRules = [{ action: "manage", subject: "all" }];
const memberRules = [{ action: "read", subject: "agent-vault-access-bundles" }];

type TMembershipFilter = { scope: string; scopeResourceType?: string; $in?: { actorUserId?: string[] } };

const buildService = ({
  rules = adminRules,
  heldBy = [],
  expiresAt
}: {
  rules?: { action: string | string[]; subject: string }[];
  // The users who already hold the grant being changed.
  heldBy?: string[];
  expiresAt?: Date;
} = {}) => {
  const tx = { raw: vi.fn() };
  const membershipDAL = {
    // Every requested user is a project member; a grant lookup returns the holders it asks about.
    find: vi.fn(async (filter: TMembershipFilter) => {
      const asked = filter.$in?.actorUserId;
      if (filter.scope === AccessScope.Project) {
        return (asked ?? []).map((actorUserId) => ({ id: `project-${actorUserId}`, actorUserId }));
      }
      return heldBy
        .filter((actorUserId) => !asked || asked.includes(actorUserId))
        .map((actorUserId) => ({ id: `grant-${actorUserId}`, actorUserId, createdAt: new Date(), isActive: true }));
    }),
    findOne: vi.fn(),
    insertMany: vi.fn(async (rows: Record<string, unknown>[]) =>
      rows.map((row, index) => ({ id: `new-grant-${index}`, createdAt: new Date(), ...row }))
    ),
    delete: vi.fn(async () => []),
    transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    lockProjectMembershipsForActors: vi.fn(async ({ userIds }: { userIds: string[] }) =>
      userIds.map((actorUserId) => ({ id: `project-${actorUserId}`, actorUserId }))
    )
  };
  const membershipRoleDAL = {
    insertMany: vi.fn(async () => []),
    findRolesByMembershipIds: vi.fn(async (ids: string[]) =>
      ids.map((membershipId) => ({ membershipId, isTemporary: Boolean(expiresAt), temporaryAccessEndTime: expiresAt }))
    )
  };
  const agentVaultServiceDAL = {
    findByIdInProject: vi.fn(async ({ id }: { id: string }) =>
      id.toLowerCase() === SERVICE.id ? { ...SERVICE, projectId: PROJECT_ID } : undefined
    ),
    lockByIdInProject: vi.fn(async ({ id }: { id: string }) => (id === SERVICE.id ? SERVICE : undefined))
  };
  const agentVaultSkillDAL = {
    findSummaryByIdInProject: vi.fn(async ({ id }: { id: string }) =>
      id.toLowerCase() === SKILL.id ? { ...SKILL, projectId: PROJECT_ID } : undefined
    ),
    lockByIdInProject: vi.fn(async ({ id }: { id: string }) => (id === SKILL.id ? SKILL : undefined))
  };
  const agentVaultPersonalValueDAL = { deleteForActorsWithoutGrant: vi.fn(async () => 0) };
  const agentVaultMemberDAL = {
    findProductMembers: vi.fn(async () => ({ members: [], totalCount: 0 })),
    findLiveProjectRoles: vi.fn(async () => [])
  };
  const agentVaultAccessBundleDAL = { findMembers: vi.fn(async () => ({ members: [], totalCount: 0 })) };

  const service = agentVaultGrantServiceFactory({
    accessBundlePermissionService: new FakeAccessBundlePermissionService().allow({
      actorId: ctx.principal.id,
      projectId: PROJECT_ID,
      rules: rules as unknown as TProjectRule[],
      reachesEveryBundle: rules === adminRules
    }),
    agentVaultAccessBundleDAL,
    agentVaultServiceDAL,
    agentVaultSkillDAL,
    agentVaultMemberDAL,
    agentVaultPersonalValueDAL,
    membershipDAL,
    membershipRoleDAL,
    userGroupMembershipDAL: { find: vi.fn(async () => []) },
    identityGroupMembershipDAL: { find: vi.fn(async () => []) },
    userDAL: { find: vi.fn(async () => [{ id: USER_ID, username: "ana", email: "ana@example.com" }]) },
    groupDAL: { find: vi.fn(async () => []) },
    machineIdentityService: { findByIds: vi.fn(async () => []) }
  } as unknown as Parameters<typeof agentVaultGrantServiceFactory>[0]);

  return {
    service,
    membershipDAL,
    membershipRoleDAL,
    agentVaultServiceDAL,
    agentVaultSkillDAL,
    agentVaultPersonalValueDAL,
    agentVaultMemberDAL
  };
};

const change = (resource: AgentVaultGrantResource, resourceId: string) => ({
  projectId: PROJECT_ID,
  ctx,
  resource,
  resourceId,
  userIds: [USER_ID],
  groupIds: [],
  machineIdentityIds: []
});

describe("agentVaultGrantService", () => {
  test("someone who can't manage grants is refused before the service is looked up, so ids stay unconfirmed", async () => {
    const { service, agentVaultServiceDAL } = buildService({ rules: memberRules });

    await expect(service.addMembers(change(AgentVaultGrantResource.Service, SERVICE.id))).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    expect(agentVaultServiceDAL.findByIdInProject).not.toHaveBeenCalled();
  });

  test("an id that isn't one of the project's services or skills is a 404 that echoes it", async () => {
    const { service } = buildService();
    const missing = "66666666-6666-4666-8666-666666666666";

    await expect(service.addMembers(change(AgentVaultGrantResource.Service, missing))).rejects.toThrow(
      new NotFoundError({ message: `Service with ID '${missing}' not found` })
    );
    await expect(service.revokeMembers(change(AgentVaultGrantResource.Skill, missing))).rejects.toThrow(
      new NotFoundError({ message: `Skill with ID '${missing}' not found` })
    );
  });

  test("granting a service writes a consumer grant on the service's stored id, whatever case the request used", async () => {
    const { service, membershipDAL, membershipRoleDAL, agentVaultServiceDAL } = buildService();

    const outcome = await service.addMembers(change(AgentVaultGrantResource.Service, SERVICE.id.toUpperCase()));

    expect(agentVaultServiceDAL.lockByIdInProject).toHaveBeenCalledWith(
      { id: SERVICE.id, projectId: PROJECT_ID },
      expect.anything()
    );
    expect(membershipDAL.insertMany).toHaveBeenCalledWith(
      [
        {
          scope: RESOURCE_SCOPE,
          scopeProjectId: PROJECT_ID,
          scopeResourceType: ResourceType.AgentVaultService,
          scopeResourceId: SERVICE.id,
          scopeOrgId: "org-1",
          actorUserId: USER_ID,
          isActive: true
        }
      ],
      expect.anything()
    );
    expect(membershipRoleDAL.insertMany).toHaveBeenCalledWith(
      [{ membershipId: "new-grant-0", role: AgentVaultResourceRole.Consumer }],
      expect.anything()
    );
    expect(outcome.members[0]).not.toHaveProperty("expiresAt");
    expect(outcome).toMatchObject({
      members: [{ type: AgentVaultMemberType.User, id: USER_ID, actorName: { name: "ana" } }],
      skipped: [],
      resource: SERVICE
    });
  });

  test("a wait for the project membership lock does not shorten a temporary grant", async () => {
    const { service, membershipDAL } = buildService();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      membershipDAL.lockProjectMembershipsForActors.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 120_000);
        return [{ id: "project-member", actorUserId: USER_ID }];
      });

      const result = await service.addMembers({ ...change(AgentVaultGrantResource.Service, SERVICE.id), expiry: "1m" });

      expect(result.members[0].expiresAt).toEqual(new Date(Date.now() + 60_000));
    } finally {
      vi.useRealTimers();
    }
  });

  test("replacing one of two expired grants deletes and cleans up only the requested actor", async () => {
    const previousEnd = new Date(Date.now() - 1000);
    const unrelatedUserId = "66666666-6666-4666-8666-666666666666";
    const { service, membershipDAL, membershipRoleDAL, agentVaultPersonalValueDAL } = buildService({
      heldBy: [USER_ID, unrelatedUserId],
      expiresAt: previousEnd
    });
    const result = await service.addMembers({ ...change(AgentVaultGrantResource.Service, SERVICE.id), expiry: "15m" });
    expect(membershipDAL.find).toHaveBeenCalledWith(
      expect.objectContaining({ scope: RESOURCE_SCOPE, scopeResourceId: SERVICE.id, $in: { actorUserId: [USER_ID] } }),
      expect.anything()
    );
    const end = result.members[0].expiresAt;
    expect(end).toBeInstanceOf(Date);
    expect(membershipDAL.delete).toHaveBeenCalledExactlyOnceWith(
      { $in: { id: [`grant-${USER_ID}`] } },
      expect.anything()
    );
    expect(agentVaultPersonalValueDAL.deleteForActorsWithoutGrant).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ serviceIds: [SERVICE.id], userIds: [USER_ID] }),
      expect.anything()
    );
    expect(membershipRoleDAL.insertMany).toHaveBeenCalledWith(
      [
        {
          membershipId: "new-grant-0",
          role: AgentVaultResourceRole.Consumer,
          isTemporary: true,
          temporaryMode: TemporaryPermissionMode.Relative,
          temporaryRange: "15m",
          temporaryAccessStartTime: new Date(end!.getTime() - 15 * 60 * 1000),
          temporaryAccessEndTime: end
        }
      ],
      expect.anything()
    );
  });

  test("keeps a duplicate active grant at its original expiry", async () => {
    const { service, membershipDAL } = buildService({
      heldBy: [USER_ID],
      expiresAt: new Date(Date.now() + 60_000)
    });
    await expect(
      service.addMembers({ ...change(AgentVaultGrantResource.Service, SERVICE.id), expiry: "30d" })
    ).resolves.toMatchObject({ members: [], skipped: [{ id: USER_ID }] });
    expect(membershipDAL.delete).not.toHaveBeenCalled();
    expect(membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  test.each(["", "tomorrow", "0m", "-15m", "999999999999999999999d"])(
    "rejects invalid grant expiry %j",
    async (expiry) => {
      const { service, membershipDAL } = buildService();
      await expect(
        service.addMembers({ ...change(AgentVaultGrantResource.Service, SERVICE.id), expiry })
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(membershipDAL.insertMany).not.toHaveBeenCalled();
    }
  );

  test("someone who already holds the skill is skipped rather than granted it twice", async () => {
    const { service, membershipDAL } = buildService({ heldBy: [USER_ID] });

    const outcome = await service.addMembers(change(AgentVaultGrantResource.Skill, SKILL.id));

    expect(membershipDAL.insertMany).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ members: [], skipped: [{ type: AgentVaultMemberType.User, id: USER_ID }] });
  });

  test("revoking a service clears the personal values of whoever no longer reaches it another way", async () => {
    const { service, membershipDAL, agentVaultPersonalValueDAL } = buildService({ heldBy: [USER_ID] });

    const outcome = await service.revokeMembers(change(AgentVaultGrantResource.Service, SERVICE.id));

    expect(membershipDAL.delete).toHaveBeenCalledWith({ $in: { id: [`grant-${USER_ID}`] } }, expect.anything());
    expect(agentVaultPersonalValueDAL.deleteForActorsWithoutGrant).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID, serviceIds: [SERVICE.id], userIds: [USER_ID] }),
      expect.anything()
    );
    expect(outcome).toMatchObject({ members: [{ type: AgentVaultMemberType.User, id: USER_ID }], skipped: [] });
  });

  test("revoking a skill removes the grant and touches no personal values", async () => {
    const { service, membershipDAL, agentVaultPersonalValueDAL } = buildService({ heldBy: [USER_ID] });

    await service.revokeMembers(change(AgentVaultGrantResource.Skill, SKILL.id));

    expect(membershipDAL.delete).toHaveBeenCalled();
    expect(agentVaultPersonalValueDAL.deleteForActorsWithoutGrant).not.toHaveBeenCalled();
  });

  test("the candidates for a grant leave out whoever already holds that skill", async () => {
    const { service, agentVaultMemberDAL } = buildService();

    await service.listAvailableMembers({
      projectId: PROJECT_ID,
      ctx,
      resource: AgentVaultGrantResource.Skill,
      resourceId: SKILL.id,
      limit: 20,
      offset: 0
    });

    expect(agentVaultMemberDAL.findProductMembers).toHaveBeenCalledWith(
      expect.objectContaining({
        excludeGrantOn: { resourceType: ResourceType.AgentVaultSkill, resourceId: SKILL.id }
      })
    );
  });
});
