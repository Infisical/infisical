import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { applicationMembershipCleanupServiceFactory } from "./application-membership-cleanup-service";

const { clearPersonalValuesInProjects, clearPersonalValuesInOrgs } = vi.hoisted(() => ({
  clearPersonalValuesInProjects: vi.fn(),
  clearPersonalValuesInOrgs: vi.fn()
}));
vi.mock("@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns", () => ({
  clearPersonalValuesInProjects,
  clearPersonalValuesInOrgs
}));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const USER_ID = uuid(10);
const IDENTITY_ID = uuid(20);
const GROUP_ID = uuid(30);
const PROJECT_A = uuid(40);
const PROJECT_B = uuid(41);
const ORG_A = uuid(50);
const ORG_B = uuid(51);
const tx = { executionPromise: Promise.resolve() } as never;

const build = () => {
  const removeResourceMembershipsInProjects = vi.fn().mockResolvedValue({ removed: [] });
  const removeResourceMembershipsInOrgs = vi.fn().mockResolvedValue({ removed: [] });
  const deps = {
    removeResourceMembershipsInProjects,
    removeResourceMembershipsInOrgs,
    membershipService: {
      within: vi.fn(() => ({ removeResourceMembershipsInProjects, removeResourceMembershipsInOrgs }))
    },
    approvalPolicyDAL: {
      deleteStepApproversBySubject: vi.fn(),
      deleteUserStepApproversInProjects: vi.fn(),
      deleteUserStepApproversInOrgs: vi.fn(),
      deleteUserBypassersInOrgs: vi.fn()
    },
    agentVaultPersonalValueDAL: { deleteForActorsWithoutGrant: vi.fn(), findProjectIdsWithValues: vi.fn() },
    userGroupMembershipDAL: { find: vi.fn() },
    identityGroupMembershipDAL: { find: vi.fn() }
  };
  const service = applicationMembershipCleanupServiceFactory(deps as never);
  return { service, deps };
};

const clearedFor = (
  projectIds: string[],
  actors: { userIds?: string[]; identityIds?: string[]; groupIds?: string[] }
): unknown[] => [
  expect.objectContaining({
    agentVaultPersonalValueDAL: expect.anything() as unknown,
    userGroupMembershipDAL: expect.anything() as unknown,
    identityGroupMembershipDAL: expect.anything() as unknown
  }) as unknown,
  { projectIds, ...actors },
  tx
];

describe("applicationMembershipCleanupService", () => {
  beforeEach(() => {
    clearPersonalValuesInProjects.mockReset();
    clearPersonalValuesInOrgs.mockReset();
  });

  test.each([
    [ApplicationMemberKind.User, USER_ID, { userIds: [USER_ID], identityIds: [], groupIds: [] }],
    [ApplicationMemberKind.Identity, IDENTITY_ID, { userIds: [], identityIds: [IDENTITY_ID], groupIds: [] }],
    [ApplicationMemberKind.Group, GROUP_ID, { userIds: [], identityIds: [], groupIds: [GROUP_ID] }]
  ])("clears a removed %s's personal values after the resource delete", async (actorKind, actorId, actors) => {
    const { service, deps } = build();

    await service.cleanupActorApplicationMemberships({ projectId: PROJECT_A, actorKind, actorId }, tx);

    expect(deps.removeResourceMembershipsInProjects).toHaveBeenCalledWith({ projectIds: [PROJECT_A], ...actors });
    expect(clearPersonalValuesInProjects.mock.calls).toEqual([clearedFor([PROJECT_A], actors)]);
    expect(deps.removeResourceMembershipsInProjects.mock.invocationCallOrder[0]).toBeLessThan(
      clearPersonalValuesInProjects.mock.invocationCallOrder[0]
    );
  });

  test("clears the removed users' values after the bulk resource delete", async () => {
    const { service, deps } = build();
    const userIds = [USER_ID, uuid(11)];

    await service.cleanupUsersApplicationMemberships({ projectId: PROJECT_B, userIds }, tx);

    expect(deps.removeResourceMembershipsInProjects).toHaveBeenCalledWith({ projectIds: [PROJECT_B], userIds });
    expect(clearPersonalValuesInProjects.mock.calls).toEqual([clearedFor([PROJECT_B], { userIds })]);
    expect(deps.removeResourceMembershipsInProjects.mock.invocationCallOrder[0]).toBeLessThan(
      clearPersonalValuesInProjects.mock.invocationCallOrder[0]
    );
  });

  test("does nothing for an empty user list", async () => {
    const { service, deps } = build();

    await service.cleanupUsersApplicationMemberships({ projectId: PROJECT_A, userIds: [] }, tx);

    expect(deps.removeResourceMembershipsInProjects).not.toHaveBeenCalled();
    expect(clearPersonalValuesInProjects).not.toHaveBeenCalled();
  });

  test("on org exit removes by org, without a project list, and clears values after the deletes", async () => {
    const { service, deps } = build();
    const orgIds = [ORG_A, ORG_B];

    await service.cleanupActorsApplicationMembershipsInOrgs(
      { orgIds, userIds: [USER_ID], identityIds: [IDENTITY_ID] },
      tx
    );

    const actors = { userIds: [USER_ID], identityIds: [IDENTITY_ID] };
    expect(deps.approvalPolicyDAL.deleteUserStepApproversInOrgs).toHaveBeenCalledWith(
      expect.objectContaining({ orgIds, userIds: [USER_ID] }),
      tx
    );
    expect(deps.approvalPolicyDAL.deleteUserBypassersInOrgs).toHaveBeenCalledWith(
      expect.objectContaining({ orgIds, userIds: [USER_ID] }),
      tx
    );
    expect(deps.removeResourceMembershipsInOrgs).toHaveBeenCalledWith({ orgIds, ...actors });
    expect(clearPersonalValuesInOrgs.mock.calls).toEqual([[expect.anything(), { orgIds, ...actors }, tx]]);
    expect(deps.removeResourceMembershipsInOrgs.mock.invocationCallOrder[0]).toBeLessThan(
      clearPersonalValuesInOrgs.mock.invocationCallOrder[0]
    );
  });

  test("on org exit does nothing without orgs", async () => {
    const { service, deps } = build();

    await service.cleanupActorsApplicationMembershipsInOrgs({ orgIds: [], userIds: [USER_ID], identityIds: [] }, tx);

    expect(deps.removeResourceMembershipsInOrgs).not.toHaveBeenCalled();
    expect(clearPersonalValuesInOrgs).not.toHaveBeenCalled();
  });
});
