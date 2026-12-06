import { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { AccessScope } from "@app/db/schemas";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";

import { membershipIdentityServiceFactory, TDeleteMembershipIdentityDTO } from "./membership-identity-service";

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
  tx = txWith()
}: { existingMembership?: Record<string, unknown> | null; tx?: Knex } = {}) => {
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
  const orgMembershipService = {
    authorizeIdentityRemoval: vi.fn(async ({ assertIdentity }: TAuthorizeArgs) => {
      await assertIdentity();
      return { membershipId: MEMBERSHIP_ID };
    })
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
    orgMembershipService: orgMembershipService as never,
    projectMembershipService: projectMembershipService as never,
    orgDAL: orgDAL as never,
    machineIdentityService: {
      findById: vi.fn().mockResolvedValue({ orgId: ROOT_ORG_ID, projectId: null })
    } as never,
    usageMeteringService: new FakeUsageMeteringService(),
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
    membershipWrites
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

describe("removeIdentityFromOrg", () => {
  beforeEach(() => vi.clearAllMocks());

  test("removes the identity in its own transaction, then bumps and audits after commit", async () => {
    const tx = txWith({ marker: "tx" });
    const { service, orgDAL, revokeActorsInOrgs, bumpRevocationVersion, createAuditLog, membershipWrites } =
      createService({ tx });
    orgDAL.transaction.mockImplementationOnce(async (cb: (tx: Knex) => Promise<unknown>) => {
      const result = await cb(tx);
      expect(bumpRevocationVersion).not.toHaveBeenCalled();
      expect(createAuditLog).not.toHaveBeenCalled();
      return result;
    });

    await service.removeIdentityFromOrg({ identityId: IDENTITY_ID, orgId: SUB_ORG_ID });

    expect(revokeActorsInOrgs).toHaveBeenCalledWith({ orgIds: [SUB_ORG_ID], identityIds: [IDENTITY_ID] }, tx);
    expect(membershipWrites.removeMembers).toHaveBeenCalledTimes(1);
    expect(bumpRevocationVersion).toHaveBeenCalledWith(IDENTITY_ID);
    expect(createAuditLog.mock.calls[0][0]).toMatchObject({
      event: { metadata: { identityId: IDENTITY_ID, projectIds: ["project-1"] } }
    });
  });
});
