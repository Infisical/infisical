import { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { AccessScope, ProjectType } from "@app/db/schemas";
import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { NotFoundError } from "@app/lib/errors";

import { membershipIdentityServiceFactory } from "./membership-identity-service";
import {
  TCreateMembershipIdentityDTO,
  TDeleteMembershipIdentityDTO,
  TUpdateMembershipIdentityDTO
} from "./membership-identity-types";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({})
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const ROOT_ORG_ID = "root-org";
const SUB_ORG_ID = "sub-org";
const IDENTITY_ID = "identity-1";
const MEMBERSHIP_ID = "membership-1";

// The org-membership delete guard only permits removing a sub-org membership of an
// identity that lives in the parent org, so root/sub/identity orgs must differ.
const buildDto = (): TDeleteMembershipIdentityDTO => ({
  actor: {
    principal: { type: "user", id: "actor-1" },
    org: { id: SUB_ORG_ID, rootOrgId: ROOT_ORG_ID, parentOrgId: ROOT_ORG_ID, shouldUseNewPrivilegeSystem: false }
  } as unknown as TDeleteMembershipIdentityDTO["actor"],
  scopeData: { scope: AccessScope.Organization, orgId: SUB_ORG_ID },
  selector: { identityId: IDENTITY_ID }
});

// sealKnexTransaction only accepts a Knex transaction, which carries executionPromise.
const txWith = (fields: Record<string, unknown> = {}) =>
  ({ executionPromise: Promise.resolve(), ...fields }) as unknown as Knex;

const createService = ({
  existingMembership = { id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID },
  projectType,
  tx = txWith(),
  missingIdentity = false
}: {
  existingMembership?: Record<string, unknown> | null;
  projectType?: ProjectType;
  tx?: Knex;
  missingIdentity?: boolean;
} = {}) => {
  const bumpIdentityRevocationVersion = vi.fn().mockResolvedValue(undefined);
  const insertOrgMembershipRevocationMarker = vi.fn().mockResolvedValue(undefined);
  const removeOrgMembershipRevocationMarkers = vi.fn().mockResolvedValue(undefined);
  const alertLifecycleService = new FakeAlertLifecycleService();
  const alertTransaction = vi.spyOn(alertLifecycleService, "within");
  const lockActorsForOrgAccess = vi.fn().mockResolvedValue(undefined);
  const membershipWrites = {
    lockOrgAccess: vi.fn().mockResolvedValue(undefined),
    deleteAttributes: vi.fn().mockResolvedValue(undefined),
    removeFromOrgOwnedGroups: vi.fn().mockResolvedValue(undefined),
    removeMembers: vi.fn().mockResolvedValue({ removed: [] })
  };
  const revoked = [{ orgId: SUB_ORG_ID, identityId: IDENTITY_ID, projectIds: ["project-1"], resources: [] }];
  const revokeActorsInOrgs = vi.fn().mockResolvedValue({ revoked, sendPamCancellations: () => {} });
  const createAuditLog = vi.fn().mockResolvedValue(undefined);

  // Access Control reads the membership under its row lock; tests that race it override applyChange.
  const orgMembershipWrites = {
    addMember: vi.fn().mockResolvedValue(undefined),
    applyChange: vi.fn().mockResolvedValue({
      wasActive: existingMembership?.isActive !== false,
      membership: { id: MEMBERSHIP_ID, roles: [] }
    })
  };
  type TAuthorizeArgs = {
    assertIdentity: () => Promise<void>;
    identityId: string;
    roles: { role: string }[];
    isActive?: boolean;
  };
  const orgIdentityMembershipService = {
    authorizeIdentityAdd: vi.fn(async ({ assertIdentity, identityId, roles }: TAuthorizeArgs) => {
      await assertIdentity();
      return { orgId: SUB_ORG_ID, actor: { type: "identity", id: identityId }, roles, customRoleIds: new Map() };
    }),
    authorizeIdentityUpdate: vi.fn(async ({ assertIdentity, identityId, roles, isActive }: TAuthorizeArgs) => {
      await assertIdentity();
      return {
        orgId: SUB_ORG_ID,
        membershipId: MEMBERSHIP_ID,
        actor: { type: "identity", id: identityId },
        roles: { roles, customRoleIds: new Map() },
        isActive,
        mustRetainAdmin: false
      };
    }),
    authorizeIdentityRemoval: vi.fn(async ({ assertIdentity }: TAuthorizeArgs) => {
      await assertIdentity();
      return { membershipId: MEMBERSHIP_ID };
    }),
    within: vi.fn(() => orgMembershipWrites)
  };

  const projectMembershipWrites = {
    removeMembers: vi.fn(async () => [
      { toJSON: () => ({ id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID, roles: [] }) }
    ])
  };
  const projectMembershipService = {
    authorizeRemoval: vi.fn(async () => ({
      scope: { scope: AccessScope.Project, orgId: SUB_ORG_ID, projectId: "project-1" },
      membershipId: MEMBERSHIP_ID
    })),
    within: vi.fn(() => projectMembershipWrites)
  };

  const membershipIdentityDAL = {
    findOne: vi.fn().mockResolvedValue(existingMembership),
    findById: vi.fn().mockResolvedValue(existingMembership),
    // The delete guards bound the removal against the target's current roles. "no-access" is filtered
    // out before resolution, so the target resolves to no roles and the boundary sees an empty ability.
    getIdentityById: vi.fn().mockResolvedValue({ roles: [{ role: "no-access" }] }),
    findByIdForUpdate: vi.fn().mockResolvedValue(existingMembership),
    find: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({ id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID }),
    updateById: vi.fn().mockImplementation(async (id: string, data: Record<string, unknown>) => ({ id, ...data })),
    deleteById: vi.fn().mockResolvedValue({ id: MEMBERSHIP_ID }),
    delete: vi.fn().mockResolvedValue([]),
    transaction: vi.fn(async (cb: (tx: Knex) => Promise<unknown>) => cb(tx))
  };

  const service = membershipIdentityServiceFactory({
    membershipService: { within: vi.fn(() => membershipWrites) } as never,
    orgIdentityMembershipService: orgIdentityMembershipService as never,
    projectMembershipService: projectMembershipService as never,
    membershipIdentityDAL: membershipIdentityDAL as never,
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(
          ActorPermission.of({ rules: [{ action: "manage", subject: "all" }] as never, usesNewPrivilegeSystem: false })
        ),
      // These tests cover revocation markers, not the privilege boundary. Built-in roles come back
      // without a `role` field, and an empty target ability clears the boundary for the actor above.
      getOrgPermissionByRoles: vi
        .fn()
        .mockImplementation(async ({ roles }: { roles: string[] }) =>
          roles.length ? [{ permission: Permission.none() }] : []
        )
    } as never,
    secretsPermissionService: {
      getProjectPermissionWithFolderGrants: vi
        .fn()
        .mockResolvedValue(
          ActorPermission.of({ rules: [{ action: "manage", subject: "all" }] as never, usesNewPrivilegeSystem: false })
        )
    } as never,
    orgDAL: {
      findById: vi.fn().mockResolvedValue({}),
      lockActorsForOrgAccess,
      findActorsWithActiveOrgAccess: vi.fn(async ({ identityIds }: { identityIds: string[] }) => ({
        userIds: new Set<string>(),
        identityIds: new Set(identityIds)
      }))
    } as never,
    identityDAL: {
      findById: vi.fn().mockResolvedValue(missingIdentity ? undefined : { orgId: ROOT_ORG_ID, projectId: null })
    } as never,
    usageMeteringService: new FakeUsageMeteringService(),
    applicationMembershipCleanupService: { cleanupActorApplicationMemberships: vi.fn() } as never,
    projectDAL: {
      findById: vi.fn().mockResolvedValue(projectType ? { id: "project-1", type: projectType } : undefined)
    } as never,
    keyStore: {
      sortedSetRangeByScore: vi.fn().mockResolvedValue([]),
      incrementSeededWithExpiry: vi.fn().mockResolvedValue(1)
    } as never,
    alertLifecycleService,
    identityAccessTokenService: {
      insertOrgMembershipRevocationMarker,
      removeOrgMembershipRevocationMarkers,
      bumpIdentityRevocationVersion
    } as never,
    projectAccessRevokeService: { revokeActorsInOrgs },
    auditLogService: { createAuditLog }
  });

  return {
    service,
    membershipIdentityDAL,
    bumpIdentityRevocationVersion,
    insertOrgMembershipRevocationMarker,
    removeOrgMembershipRevocationMarkers,
    alertLifecycleService,
    alertTransaction,
    lockActorsForOrgAccess,
    revokeActorsInOrgs,
    createAuditLog,
    membershipWrites,
    orgMembershipWrites
  };
};

describe("deleteMembership org revocation bump ordering", () => {
  beforeEach(() => vi.clearAllMocks());

  test("bumps the revocation version after committing its own transaction", async () => {
    const { service, membershipIdentityDAL, bumpIdentityRevocationVersion, insertOrgMembershipRevocationMarker } =
      createService();

    const result = await service.deleteMembership(buildDto());

    expect(membershipIdentityDAL.transaction).toHaveBeenCalledTimes(1);
    expect(insertOrgMembershipRevocationMarker).toHaveBeenCalledTimes(1);
    // The marker is written inside the service-owned transaction, the bump runs after it.
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledTimes(1);
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledWith({ identityId: IDENTITY_ID });
    expect(result).not.toHaveProperty("revocationBumpPending");
  });

  test("defers the bump to the caller when an external transaction is supplied", async () => {
    const { service, membershipIdentityDAL, bumpIdentityRevocationVersion, insertOrgMembershipRevocationMarker } =
      createService();

    const result = await service.deleteMembership(buildDto(), txWith());

    // The caller owns the tx, so we cannot know when it commits: never bump inline.
    expect(membershipIdentityDAL.transaction).not.toHaveBeenCalled();
    expect(insertOrgMembershipRevocationMarker).toHaveBeenCalledTimes(1);
    expect(bumpIdentityRevocationVersion).not.toHaveBeenCalled();
    expect(result).toMatchObject({ revocationBumpPending: { identityId: IDENTITY_ID } });
  });
});

describe("deleteMembership org project access", () => {
  beforeEach(() => vi.clearAllMocks());

  test("revokes everything the org granted the identity in its transaction and audits it after commit", async () => {
    const tx = txWith({ marker: "tx" });
    const { service, revokeActorsInOrgs, createAuditLog } = createService({ tx });

    await service.deleteMembership(buildDto());

    expect(revokeActorsInOrgs).toHaveBeenCalledWith({ orgIds: [SUB_ORG_ID], identityIds: [IDENTITY_ID] }, tx);
    expect(createAuditLog).toHaveBeenCalledTimes(1);
  });

  test("hands the revoked access to the caller instead of auditing when it owns the transaction", async () => {
    const { service, createAuditLog } = createService();

    const result = await service.deleteMembership(buildDto(), txWith());

    expect(createAuditLog).not.toHaveBeenCalled();
    expect(result).toMatchObject({ revokedProjectAccess: [{ identityId: IDENTITY_ID, projectIds: ["project-1"] }] });
  });

  test("removing a project membership leaves the rest of the org alone", async () => {
    const { service, revokeActorsInOrgs } = createService();

    await service.deleteMembership({
      ...buildDto(),
      scopeData: { scope: AccessScope.Project, orgId: SUB_ORG_ID, projectId: "project-1" }
    });

    expect(revokeActorsInOrgs).not.toHaveBeenCalled();
  });
});

const PROJECT_ID = "project-1";

describe("deleteMembership alert cleanup", () => {
  beforeEach(() => vi.clearAllMocks());

  test("removing an org membership reaps the identity's alerts across the whole org", async () => {
    const { service, membershipWrites, alertLifecycleService, alertTransaction } = createService();

    await service.deleteMembership(buildDto());

    // No projectId: the identity leaves the org entirely, so its project-scoped alerts here go too.
    expect(alertLifecycleService.deletedForResource).toHaveLength(1);
    expect(alertLifecycleService.deletedForResource[0]).toMatchObject({
      orgId: SUB_ORG_ID,
      resourceType: "identity.authentication",
      resourceId: IDENTITY_ID
    });
    expect(alertLifecycleService.deletedForResource[0].projectId).toBeUndefined();
    // Reaped at the end of the transaction: the write locks it takes on the org-wide alerts table
    // must not be held across the membership work that precedes it.
    expect(alertTransaction.mock.invocationCallOrder[0]).toBeGreaterThan(
      membershipWrites.removeMembers.mock.invocationCallOrder[0]
    );
  });

  test("removing a project membership reaps only that project's alerts", async () => {
    const { service, alertLifecycleService } = createService();

    await service.deleteMembership({
      ...buildDto(),
      scopeData: { scope: AccessScope.Project, orgId: SUB_ORG_ID, projectId: PROJECT_ID }
    });

    // The identity still exists in the org, so its org-scoped alert must survive.
    expect(alertLifecycleService.deletedForResource).toHaveLength(1);
    expect(alertLifecycleService.deletedForResource[0]).toMatchObject({
      orgId: SUB_ORG_ID,
      projectId: PROJECT_ID,
      resourceType: "identity.authentication",
      resourceId: IDENTITY_ID
    });
  });
});

describe("deleteMembership org access reconcile", () => {
  beforeEach(() => vi.clearAllMocks());

  test("removing an org membership removes it through Access Control, which emits the removal", async () => {
    const { service, membershipWrites } = createService();

    await service.deleteMembership(buildDto());

    expect(membershipWrites.removeMembers).toHaveBeenCalledTimes(1);
    expect(membershipWrites.removeMembers.mock.calls[0][0]).toMatchObject({
      scope: { scope: AccessScope.Organization, orgId: SUB_ORG_ID },
      actors: [{ type: "identity", id: IDENTITY_ID }]
    });
  });
});

describe("deleteMembership org removal", () => {
  beforeEach(() => vi.clearAllMocks());

  test("deletes the identity's rows in the org, its metadata there and its rows in the org's own groups", async () => {
    const tx = txWith({ marker: "tx" });
    const { service, membershipWrites } = createService({ tx });

    await service.deleteMembership(buildDto());

    expect(membershipWrites.removeMembers.mock.calls[0][0]).toMatchObject({
      scope: { scope: AccessScope.Organization, orgId: SUB_ORG_ID }
    });
    expect(membershipWrites.deleteAttributes.mock.calls[0][0]).toMatchObject({
      orgId: SUB_ORG_ID,
      actor: { type: "identity", id: IDENTITY_ID }
    });
    expect(membershipWrites.removeFromOrgOwnedGroups).toHaveBeenCalledWith({
      orgIds: [SUB_ORG_ID],
      userIds: [],
      identityIds: [IDENTITY_ID]
    });
  });

  test("takes the org access lock that group additions take, before anything is removed", async () => {
    const tx = txWith({ marker: "tx" });
    const { service, membershipWrites } = createService({ tx });

    await service.deleteMembership(buildDto());

    expect(membershipWrites.lockOrgAccess).toHaveBeenCalledWith({ rootOrgId: SUB_ORG_ID, actorIds: [IDENTITY_ID] });
    expect(membershipWrites.lockOrgAccess.mock.invocationCallOrder[0]).toBeLessThan(
      membershipWrites.removeMembers.mock.invocationCallOrder[0]
    );
  });

  test("revokes project access before the membership delete so the removed project rows are audited", async () => {
    const { service, membershipWrites, revokeActorsInOrgs } = createService();

    await service.deleteMembership(buildDto());

    expect(revokeActorsInOrgs.mock.invocationCallOrder[0]).toBeLessThan(
      membershipWrites.removeMembers.mock.invocationCallOrder[0]
    );
  });

  test("leaves the org's groups before the revoke so its personal value clear sees the identity out of them", async () => {
    const { service, membershipWrites, revokeActorsInOrgs } = createService();

    await service.deleteMembership(buildDto());

    expect(membershipWrites.removeFromOrgOwnedGroups.mock.invocationCallOrder[0]).toBeLessThan(
      revokeActorsInOrgs.mock.invocationCallOrder[0]
    );
  });

  test("removing a project membership leaves the identity's groups alone", async () => {
    const { service, membershipWrites } = createService();

    await service.deleteMembership({
      ...buildDto(),
      scopeData: { scope: AccessScope.Project, orgId: SUB_ORG_ID, projectId: PROJECT_ID }
    });

    expect(membershipWrites.removeFromOrgOwnedGroups).not.toHaveBeenCalled();
  });
});

describe("removeIdentityFromOrg", () => {
  beforeEach(() => vi.clearAllMocks());

  test("removes the identity in its own transaction, then bumps and audits after commit", async () => {
    const tx = txWith({ marker: "tx" });
    const {
      service,
      membershipIdentityDAL,
      revokeActorsInOrgs,
      bumpIdentityRevocationVersion,
      createAuditLog,
      membershipWrites
    } = createService({ tx });
    membershipIdentityDAL.transaction.mockImplementationOnce(async (cb: (tx: Knex) => Promise<unknown>) => {
      const result = await cb(tx);
      expect(bumpIdentityRevocationVersion).not.toHaveBeenCalled();
      expect(createAuditLog).not.toHaveBeenCalled();
      return result;
    });

    await service.removeIdentityFromOrg({ identityId: IDENTITY_ID, orgId: SUB_ORG_ID });

    expect(revokeActorsInOrgs).toHaveBeenCalledWith({ orgIds: [SUB_ORG_ID], identityIds: [IDENTITY_ID] }, tx);
    expect(membershipWrites.removeMembers).toHaveBeenCalledTimes(1);
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledWith({ identityId: IDENTITY_ID });
    expect(createAuditLog.mock.calls[0][0]).toMatchObject({
      event: { metadata: { identityId: IDENTITY_ID, projectIds: ["project-1"] } }
    });
  });
});

const buildCreateDto = (): TCreateMembershipIdentityDTO => ({
  actor: buildDto().actor,
  scopeData: { scope: AccessScope.Organization, orgId: SUB_ORG_ID },
  data: { identityId: IDENTITY_ID, roles: [{ role: "member", isTemporary: false }] }
});

const buildUpdateDto = (isActive?: boolean): TUpdateMembershipIdentityDTO => ({
  actor: buildDto().actor,
  scopeData: { scope: AccessScope.Organization, orgId: SUB_ORG_ID },
  selector: { identityId: IDENTITY_ID },
  data: { isActive, roles: [{ role: "member", isTemporary: false }] }
});

describe("createMembership org revocation restore", () => {
  beforeEach(() => vi.clearAllMocks());

  test("removes org-scoped markers in the transaction and bumps after commit on re-add", async () => {
    const { service, membershipIdentityDAL, bumpIdentityRevocationVersion, removeOrgMembershipRevocationMarkers } =
      createService({ existingMembership: null });

    await service.createMembership(buildCreateDto());

    expect(membershipIdentityDAL.transaction).toHaveBeenCalledTimes(1);
    expect(removeOrgMembershipRevocationMarkers).toHaveBeenCalledTimes(1);
    expect(removeOrgMembershipRevocationMarkers).toHaveBeenCalledWith({
      identityId: IDENTITY_ID,
      orgId: SUB_ORG_ID,
      tx: expect.anything() as Knex
    });
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledTimes(1);
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledWith({ identityId: IDENTITY_ID });
  });
});

describe("updateMembership org revocation restore", () => {
  beforeEach(() => vi.clearAllMocks());

  test("reactivating an inactive membership removes markers and bumps, never inserts one", async () => {
    const {
      service,
      bumpIdentityRevocationVersion,
      insertOrgMembershipRevocationMarker,
      removeOrgMembershipRevocationMarkers
    } = createService({ existingMembership: { id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID, isActive: false } });

    await service.updateMembership(buildUpdateDto(true));

    expect(insertOrgMembershipRevocationMarker).not.toHaveBeenCalled();
    expect(removeOrgMembershipRevocationMarkers).toHaveBeenCalledTimes(1);
    expect(removeOrgMembershipRevocationMarkers).toHaveBeenCalledWith({
      identityId: IDENTITY_ID,
      orgId: SUB_ORG_ID,
      tx: expect.anything() as Knex
    });
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledTimes(1);
  });

  test("deactivating an active membership inserts a marker and bumps, never removes markers", async () => {
    const {
      service,
      bumpIdentityRevocationVersion,
      insertOrgMembershipRevocationMarker,
      removeOrgMembershipRevocationMarkers
    } = createService({ existingMembership: { id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID, isActive: true } });

    await service.updateMembership(buildUpdateDto(false));

    expect(insertOrgMembershipRevocationMarker).toHaveBeenCalledTimes(1);
    expect(removeOrgMembershipRevocationMarkers).not.toHaveBeenCalled();
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledTimes(1);
  });

  test("an already-active membership updated without an isActive change touches nothing", async () => {
    const {
      service,
      bumpIdentityRevocationVersion,
      insertOrgMembershipRevocationMarker,
      removeOrgMembershipRevocationMarkers
    } = createService({ existingMembership: { id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID, isActive: true } });

    await service.updateMembership(buildUpdateDto(undefined));

    expect(insertOrgMembershipRevocationMarker).not.toHaveBeenCalled();
    expect(removeOrgMembershipRevocationMarkers).not.toHaveBeenCalled();
    expect(bumpIdentityRevocationVersion).not.toHaveBeenCalled();
  });

  test("decides revoke/restore from the row-locked in-transaction read, not the stale pre-read", async () => {
    // Pre-transaction read says active; by the time the tx locks the row a
    // concurrent update deactivated it. Reactivating must follow the locked
    // read (restore), not the stale snapshot (no-op).
    const {
      service,
      orgMembershipWrites,
      bumpIdentityRevocationVersion,
      insertOrgMembershipRevocationMarker,
      removeOrgMembershipRevocationMarkers
    } = createService({ existingMembership: { id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID, isActive: true } });
    orgMembershipWrites.applyChange.mockResolvedValue({
      wasActive: false,
      membership: { id: MEMBERSHIP_ID, roles: [] }
    });

    await service.updateMembership(buildUpdateDto(true));

    expect(removeOrgMembershipRevocationMarkers).toHaveBeenCalledTimes(1);
    expect(insertOrgMembershipRevocationMarker).not.toHaveBeenCalled();
    expect(bumpIdentityRevocationVersion).toHaveBeenCalledTimes(1);
  });
});

describe("deleteMembership of a machine identity that doesn't exist", () => {
  beforeEach(() => vi.clearAllMocks());

  test("should answer not found and remove nothing", async () => {
    // Setup
    const { service, membershipIdentityDAL } = createService({ missingIdentity: true });

    // Action
    const result = service.deleteMembership(buildDto());

    // Assert
    await expect(result).rejects.toThrow(`Machine identity with ID '${IDENTITY_ID}' not found`);
    expect(membershipIdentityDAL.transaction).not.toHaveBeenCalled();
  });
});

describe("createMembership of a machine identity that doesn't exist", () => {
  beforeEach(() => vi.clearAllMocks());

  test("should answer not found and link nothing", async () => {
    // Setup
    const { service, membershipIdentityDAL } = createService({ missingIdentity: true, existingMembership: null });

    // Action
    const result = service.createMembership(buildCreateDto());

    // Assert
    await expect(result).rejects.toThrow(NotFoundError);
    await expect(result).rejects.toThrow(`Machine identity with ID '${IDENTITY_ID}' not found`);
    expect(membershipIdentityDAL.transaction).not.toHaveBeenCalled();
  });
});

describe("updateMembership of a machine identity that doesn't exist", () => {
  beforeEach(() => vi.clearAllMocks());

  test("should answer not found and change nothing", async () => {
    // Setup
    const { service, membershipIdentityDAL } = createService({ missingIdentity: true });

    // Action
    const result = service.updateMembership(buildUpdateDto());

    // Assert
    await expect(result).rejects.toThrow(NotFoundError);
    await expect(result).rejects.toThrow(`Machine identity with ID '${IDENTITY_ID}' not found`);
    expect(membershipIdentityDAL.transaction).not.toHaveBeenCalled();
  });
});
