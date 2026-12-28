import { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { AccessScope } from "@app/db/schemas";
import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { Meter } from "@app/domains/platform/license/ce/module";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";

import {
  membershipIdentityServiceFactory,
  TDeleteIdentityDTO,
  TDeleteMembershipIdentityDTO
} from "./membership-identity-service";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({})
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// Reads the instance config from the database; the routing under test does not depend on it.
vi.mock("../super-admin/super-admin-fns", () => ({
  validateIdentityUpdateForSuperAdminPrivileges: vi.fn().mockResolvedValue(undefined)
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

const restoreIdentity = (orgId: string, projectId: string | null = null) =>
  Identity.restore({
    id: IDENTITY_ID,
    name: "ci-bot",
    orgId,
    projectId,
    hasDeleteProtection: false,
    isDisabled: false,
    authMethod: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    version: "1"
  });

const createService = ({
  existingMembership = { id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID },
  tx = txWith(),
  identity = restoreIdentity(ROOT_ORG_ID),
  isOrgMember = true
}: {
  existingMembership?: Record<string, unknown> | null;
  tx?: Knex;
  identity?: Identity | null;
  isOrgMember?: boolean;
} = {}) => {
  const usageMeteringService = new FakeUsageMeteringService();
  const deleteOwnedOrgIdentity = vi.fn().mockResolvedValue({ id: IDENTITY_ID, orgId: SUB_ORG_ID });
  const bumpRevocationVersion = vi.fn().mockResolvedValue(undefined);
  const insertOrgMembershipRevocation = vi.fn().mockResolvedValue(undefined);
  const alertLifecycleService = new FakeAlertLifecycleService();
  const alertTransaction = vi.spyOn(alertLifecycleService, "within");
  const membershipWrites = {
    lockOrgAccess: vi.fn().mockResolvedValue(undefined),
    deleteAttributes: vi.fn().mockResolvedValue(undefined),
    removeFromOrgOwnedGroups: vi.fn().mockResolvedValue(undefined),
    removeMembers: vi.fn().mockResolvedValue({ removed: [] })
  };
  const revoked = [{ orgId: SUB_ORG_ID, identityId: IDENTITY_ID, projectIds: ["project-1"], resources: [] }];
  const revokeActorsInOrgs = vi.fn().mockResolvedValue({ revoked, sendPamCancellations: () => {} });
  const createAuditLog = vi.fn().mockResolvedValue(undefined);

  type TAuthorizeArgs = { assertIdentity: () => Promise<void> };
  const orgIdentityMembershipService = {
    authorizeIdentityRemoval: vi.fn(async ({ assertIdentity }: TAuthorizeArgs) => {
      await assertIdentity();
      return { membershipId: MEMBERSHIP_ID };
    }),
    assertCanManageIdentity: vi.fn().mockResolvedValue(undefined)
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

  const orgDAL = {
    findById: vi.fn().mockResolvedValue({}),
    transaction: vi.fn(async (cb: (tx: Knex) => Promise<unknown>) => cb(tx))
  };

  const service = membershipIdentityServiceFactory({
    membershipService: {
      within: vi.fn(() => membershipWrites),
      getMemberById: vi.fn(async () =>
        existingMembership ? { toJSON: () => ({ ...existingMembership, roles: [] }) } : null
      )
    } as never,
    orgIdentityMembershipService: orgIdentityMembershipService as never,
    projectMembershipService: projectMembershipService as never,
    orgDAL: orgDAL as never,
    machineIdentityService: {
      deleteOwnedOrgIdentity,
      findById: vi.fn().mockResolvedValue(identity),
      findIdentityMembership: vi
        .fn()
        .mockResolvedValue(
          isOrgMember && identity
            ? { scopeOrgId: SUB_ORG_ID, roles: [{ role: "member" }], identity: identity.toJSON() }
            : null
        )
    } as never,
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(
          ActorPermission.of({ rules: [{ action: "manage", subject: "all" }] as never, usesNewPrivilegeSystem: true })
        ),
      getOrgPermissionByRoles: vi.fn().mockResolvedValue([{ permission: Permission.fromRules({ rules: [] }) }])
    } as never,
    instanceConfigService: new FakeInstanceConfigService(),
    usageMeteringService,
    applicationMembershipCleanupService: { cleanupActorApplicationMemberships: vi.fn() } as never,
    keyStore: { incrementSeededWithExpiry: vi.fn().mockResolvedValue(1) },
    alertLifecycleService,
    accessTokenService: {
      within: () => ({ insertOrgMembershipRevocation }),
      bumpRevocationVersion
    } as never,
    projectAccessRevokeService: { revokeActorsInOrgs },
    auditLogService: { createAuditLog }
  });

  return {
    service,
    orgDAL,
    bumpRevocationVersion,
    insertOrgMembershipRevocation,
    alertLifecycleService,
    alertTransaction,
    revokeActorsInOrgs,
    createAuditLog,
    membershipWrites,
    deleteOwnedOrgIdentity,
    usageMeteringService,
    assertCanManageIdentity: orgIdentityMembershipService.assertCanManageIdentity
  };
};

describe("deleteMembership org revocation bump ordering", () => {
  beforeEach(() => vi.clearAllMocks());

  test("bumps the revocation version after committing its own transaction", async () => {
    const { service, orgDAL, bumpRevocationVersion, insertOrgMembershipRevocation } = createService();

    const result = await service.deleteMembership(buildDto());

    expect(orgDAL.transaction).toHaveBeenCalledTimes(1);
    expect(insertOrgMembershipRevocation).toHaveBeenCalledTimes(1);
    // The marker is written inside the service-owned transaction, the bump runs after it.
    expect(bumpRevocationVersion).toHaveBeenCalledTimes(1);
    expect(bumpRevocationVersion).toHaveBeenCalledWith(IDENTITY_ID);
    expect(result).toEqual({ membership: { id: MEMBERSHIP_ID, actorIdentityId: IDENTITY_ID } });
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

const buildDeleteIdentityDto = (): TDeleteIdentityDTO =>
  ({
    actor: {
      principal: { type: "user", id: "actor-1" },
      org: { id: SUB_ORG_ID, rootOrgId: ROOT_ORG_ID, parentOrgId: ROOT_ORG_ID, shouldUseNewPrivilegeSystem: true }
    },
    id: IDENTITY_ID
  }) as unknown as TDeleteIdentityDTO;

describe("deleteIdentity", () => {
  beforeEach(() => vi.clearAllMocks());

  test("an identity the actor's org owns is deleted by the Machine Identities domain", async () => {
    const { service, deleteOwnedOrgIdentity, orgDAL } = createService({ identity: restoreIdentity(SUB_ORG_ID) });

    await service.deleteIdentity(buildDeleteIdentityDto());

    expect(deleteOwnedOrgIdentity).toHaveBeenCalledWith({
      actor: buildDeleteIdentityDto().actor,
      identityId: IDENTITY_ID
    });
    expect(orgDAL.transaction).not.toHaveBeenCalled();
  });

  test("a parent org's identity is removed in its own transaction, then bumped, audited and metered", async () => {
    const tx = txWith({ marker: "tx" });
    const {
      service,
      orgDAL,
      revokeActorsInOrgs,
      bumpRevocationVersion,
      createAuditLog,
      membershipWrites,
      deleteOwnedOrgIdentity,
      usageMeteringService
    } = createService({ tx });
    orgDAL.transaction.mockImplementationOnce(async (cb: (tx: Knex) => Promise<unknown>) => {
      const result = await cb(tx);
      expect(bumpRevocationVersion).not.toHaveBeenCalled();
      expect(createAuditLog).not.toHaveBeenCalled();
      return result;
    });

    const removed = await service.deleteIdentity(buildDeleteIdentityDto());

    expect(removed).toMatchObject({ id: IDENTITY_ID, orgId: SUB_ORG_ID });
    expect(deleteOwnedOrgIdentity).not.toHaveBeenCalled();
    expect(revokeActorsInOrgs).toHaveBeenCalledWith({ orgIds: [SUB_ORG_ID], identityIds: [IDENTITY_ID] }, tx);
    expect(membershipWrites.removeMembers).toHaveBeenCalledTimes(1);
    expect(bumpRevocationVersion).toHaveBeenCalledWith(IDENTITY_ID);
    expect(createAuditLog.mock.calls[0][0]).toMatchObject({
      event: { metadata: { identityId: IDENTITY_ID, projectIds: ["project-1"] } }
    });
    expect(usageMeteringService.emitted).toEqual([
      [SUB_ORG_ID, Meter.Identities],
      [SUB_ORG_ID, Meter.SecretIdentities],
      [SUB_ORG_ID, Meter.PamIdentities]
    ]);
  });

  test("a parent org's project identity is refused", async () => {
    const { service, orgDAL } = createService({ identity: restoreIdentity(ROOT_ORG_ID, "p-1") });

    await expect(service.deleteIdentity(buildDeleteIdentityDto())).rejects.toThrow("Identity is managed by project");
    expect(orgDAL.transaction).not.toHaveBeenCalled();
  });

  test("an identity that is not a member of the actor's org is not found", async () => {
    const { service, orgDAL } = createService({ isOrgMember: false });

    await expect(service.deleteIdentity(buildDeleteIdentityDto())).rejects.toThrow(
      `Failed to find identity with id ${IDENTITY_ID}`
    );
    expect(orgDAL.transaction).not.toHaveBeenCalled();
  });

  test("an identity that does not exist is not found", async () => {
    const { service } = createService({ identity: null });

    await expect(service.deleteIdentity(buildDeleteIdentityDto())).rejects.toThrow(
      `Failed to find identity with id ${IDENTITY_ID}`
    );
  });

  test("should check link-identity before unlinking a parent org's identity, and unlink nothing when refused", async () => {
    // Setup
    const { service, orgDAL, assertCanManageIdentity } = createService();
    assertCanManageIdentity.mockRejectedValueOnce(
      new Error("You are not allowed to link-identity on sub-organization")
    );
    const dto = buildDeleteIdentityDto();

    // Action
    const result = service.deleteIdentity(dto);

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to link-identity on sub-organization");
    expect(assertCanManageIdentity).toHaveBeenCalledWith({ actor: dto.actor, identityOrgId: ROOT_ORG_ID });
    expect(orgDAL.transaction).not.toHaveBeenCalled();
  });

  test("should not check link-identity when deleting an identity the actor's org owns", async () => {
    // Setup
    const { service, assertCanManageIdentity } = createService({ identity: restoreIdentity(SUB_ORG_ID) });

    // Action
    await service.deleteIdentity(buildDeleteIdentityDto());

    // Assert
    expect(assertCanManageIdentity).not.toHaveBeenCalled();
  });
});

describe("deleteMembership of a machine identity that doesn't exist", () => {
  beforeEach(() => vi.clearAllMocks());

  test("should answer not found and remove nothing", async () => {
    // Setup
    const { service, orgDAL, membershipWrites } = createService({ identity: null });

    // Action
    const result = service.deleteMembership(buildDto());

    // Assert
    await expect(result).rejects.toThrow(`Machine identity with ID '${IDENTITY_ID}' not found`);
    expect(orgDAL.transaction).not.toHaveBeenCalled();
    expect(membershipWrites.removeMembers).not.toHaveBeenCalled();
  });
});
