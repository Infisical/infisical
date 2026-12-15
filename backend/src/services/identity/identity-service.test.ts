import { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { identityServiceFactory } from "./identity-service";
import { TDeleteIdentityDTO } from "./identity-types";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({})
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// The delete path opens with an instance-admin check that reads server config from the database.
vi.mock("../super-admin/super-admin-fns", () => ({
  validateIdentityUpdateForSuperAdminPrivileges: vi.fn().mockResolvedValue(undefined),
  isSuperAdmin: vi.fn().mockReturnValue(false)
}));

const ORG_ID = "org-1";
const ROOT_ORG_ID = "root-org";
const IDENTITY_ID = "identity-1";
const RESOURCE_TYPE = "identity.authentication";

// A sentinel so a test can prove a call joined the service's transaction rather than
// checking out its own connection. sealKnexTransaction only accepts a Knex transaction, which carries executionPromise.
const TX = { sentinel: "tx", executionPromise: Promise.resolve() } as unknown as Knex;

const buildDto = (): TDeleteIdentityDTO =>
  ({
    actor: {
      principal: { type: "user", id: "actor-1" },
      org: { id: ORG_ID, shouldUseNewPrivilegeSystem: false }
    },
    id: IDENTITY_ID
  }) as unknown as TDeleteIdentityDTO;

const createService = ({
  // Equal to the actor's org means the identity lives here and the row itself is deleted. Different
  // means it was only invited in, so the delete just takes the membership away.
  identityOrgId = ORG_ID,
  hasDeleteProtection = false,
  identityName = "ident"
}: { identityOrgId?: string; hasDeleteProtection?: boolean; identityName?: string } = {}) => {
  const alertLifecycleService = new FakeAlertLifecycleService();
  const removeIdentityFromOrg = vi.fn().mockResolvedValue(undefined);
  const assertCanManageIdentity = vi.fn().mockResolvedValue(undefined);
  const membershipRoleDAL = {
    findRolesByMembershipIds: vi.fn().mockResolvedValue([{ role: "member" }]),
    delete: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({})
  };

  const identityDAL = {
    transaction: vi.fn(async (cb: (tx: Knex) => Promise<unknown>) => cb(TX)),
    deleteById: vi.fn().mockResolvedValue({ id: IDENTITY_ID, name: "ident" }),
    findById: vi.fn().mockResolvedValue({ id: IDENTITY_ID, name: identityName, orgId: identityOrgId, projectId: null }),
    updateById: vi.fn().mockResolvedValue({ id: IDENTITY_ID, name: "renamed", orgId: identityOrgId })
  };

  const membershipIdentityDAL = {
    getIdentityById: vi.fn().mockResolvedValue({
      scopeOrgId: ORG_ID,
      // The real query inner-joins MembershipRole, so a membership always carries at least one role.
      roles: [{ role: "member" }],
      identity: { id: IDENTITY_ID, orgId: identityOrgId, projectId: null, hasDeleteProtection }
    })
  };

  const licenseService = new FakeLicenseService();

  const service = identityServiceFactory({
    identityDAL: identityDAL as never,
    identityMetadataDAL: { delete: vi.fn().mockResolvedValue(undefined) } as never,
    identityOrgMembershipDAL: {} as never,
    membershipIdentityDAL: membershipIdentityDAL as never,
    membershipIdentityService: { removeIdentityFromOrg },
    orgIdentityMembershipService: { assertCanManageIdentity },
    membershipRoleDAL: membershipRoleDAL as never,
    identityProjectDAL: { findByIdentityId: vi.fn() } as never,
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(
          ActorPermission.of({ rules: [{ action: "manage", subject: "all" }], usesNewPrivilegeSystem: false })
        ),
      getOrgPermissionByRoles: vi.fn().mockResolvedValue([{ permission: Permission.fromRules({ rules: [] }) }])
    } as never,
    licenseService,
    usageMeteringService: new FakeUsageMeteringService(),
    organizationsService: new FakeOrganizationsService(),
    instanceConfigService: new FakeInstanceConfigService(),
    keyStore: { sortedSetRangeByScore: vi.fn().mockResolvedValue([]) } as never,
    orgDAL: {
      findEffectiveOrgMembership: vi.fn().mockResolvedValue({ id: "membership-1", scopeOrgId: ORG_ID })
    } as never,
    alertLifecycleService,
    identityAccessTokenService: {
      insertIdentityWideRevocationMarker: vi.fn().mockResolvedValue(undefined),
      bumpIdentityRevocationVersion: vi.fn().mockResolvedValue(undefined)
    } as never
  });

  return {
    service,
    identityDAL,
    alertLifecycleService,
    removeIdentityFromOrg,
    assertCanManageIdentity,
    membershipRoleDAL
  };
};

describe("deleteIdentity sub-org removal", () => {
  beforeEach(() => vi.clearAllMocks());

  test("removing an identity that belongs to another org takes the same path as removing its membership", async () => {
    const { service, identityDAL, removeIdentityFromOrg } = createService({ identityOrgId: ROOT_ORG_ID });

    await service.deleteIdentity(buildDto());

    expect(removeIdentityFromOrg).toHaveBeenCalledWith({ identityId: IDENTITY_ID, orgId: ORG_ID });
    expect(identityDAL.deleteById).not.toHaveBeenCalled();
  });

  test("deleting the identity row leaves the membership service alone", async () => {
    const { service, removeIdentityFromOrg } = createService();

    await service.deleteIdentity(buildDto());

    expect(removeIdentityFromOrg).not.toHaveBeenCalled();
  });
});

describe("link-identity on a root identity linked into a sub-org", () => {
  beforeEach(() => vi.clearAllMocks());

  test("should check link-identity before unlinking an identity another org owns, and unlink nothing when refused", async () => {
    // Setup
    const { service, removeIdentityFromOrg, assertCanManageIdentity } = createService({ identityOrgId: ROOT_ORG_ID });
    assertCanManageIdentity.mockRejectedValueOnce(
      new Error("You are not allowed to link-identity on sub-organization")
    );
    const dto = buildDto();

    // Action
    const result = service.deleteIdentity(dto);

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to link-identity on sub-organization");
    expect(assertCanManageIdentity).toHaveBeenCalledWith({ actor: dto.actor, identityOrgId: ROOT_ORG_ID });
    expect(removeIdentityFromOrg).not.toHaveBeenCalled();
  });

  test("should not check link-identity when deleting an identity the org owns", async () => {
    // Setup
    const { service, assertCanManageIdentity } = createService();

    // Action
    await service.deleteIdentity(buildDto());

    // Assert
    expect(assertCanManageIdentity).not.toHaveBeenCalled();
  });

  test("should check link-identity before changing a role, and change nothing when refused", async () => {
    // Setup
    const { service, assertCanManageIdentity, membershipRoleDAL } = createService({ identityOrgId: ROOT_ORG_ID });
    assertCanManageIdentity.mockRejectedValueOnce(
      new Error("You are not allowed to link-identity on sub-organization")
    );
    const dto = buildDto();

    // Action
    const result = service.updateIdentity({ ...dto, role: "admin" } as never);

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to link-identity on sub-organization");
    expect(assertCanManageIdentity).toHaveBeenCalledWith({ actor: dto.actor, identityOrgId: ROOT_ORG_ID });
    expect(membershipRoleDAL.create).not.toHaveBeenCalled();
  });

  test("should not check link-identity when the update changes no role", async () => {
    // Setup
    const { service, assertCanManageIdentity } = createService({ identityOrgId: ROOT_ORG_ID });

    // Action
    await service.updateIdentity({ ...buildDto(), hasDeleteProtection: true } as never);

    // Assert
    expect(assertCanManageIdentity).not.toHaveBeenCalled();
  });
});

describe("deleteIdentity alert cleanup", () => {
  beforeEach(() => vi.clearAllMocks());

  test("deleting the identity row reaps its alerts in every org, in the same transaction", async () => {
    const { service, identityDAL, alertLifecycleService } = createService();

    await service.deleteIdentity(buildDto());

    // alerts.resourceId has no FK, and the identity can have been watched from a child org it was
    // invited into, so the reap must not be filtered by org.
    expect(alertLifecycleService.deletedForDeletedResource).toHaveLength(1);
    const [deletion] = alertLifecycleService.deletedForDeletedResource;
    expect(deletion).toMatchObject({ resourceType: RESOURCE_TYPE, resourceId: IDENTITY_ID });
    expect(deletion.transaction).not.toBeNull();
    // Same tx as the row delete: the alerts come back if the delete rolls back.
    expect(identityDAL.deleteById).toHaveBeenCalledWith(IDENTITY_ID, TX);
  });

  test("delete protection stops the delete before anything is reaped", async () => {
    const { service, alertLifecycleService } = createService({ hasDeleteProtection: true });

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow("Identity has delete protection");

    expect(alertLifecycleService.deletedForDeletedResource).toHaveLength(0);
  });
});

describe("updateIdentity name check", () => {
  const SOFT_HYPHEN = String.fromCharCode(0xad);
  const LEGACY_NAME = `ci${SOFT_HYPHEN}bot`;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("an unchanged name is let through even if it predates the rule", async () => {
    const { service, identityDAL } = createService({ identityName: LEGACY_NAME });

    await service.updateIdentity({ ...buildDto(), name: LEGACY_NAME, hasDeleteProtection: true } as never);

    expect(identityDAL.updateById).toHaveBeenCalledWith(
      IDENTITY_ID,
      { name: LEGACY_NAME, hasDeleteProtection: true },
      TX
    );
  });

  test("a rename to an unsafe name is refused", async () => {
    const { service, identityDAL } = createService();

    await expect(service.updateIdentity({ ...buildDto(), name: LEGACY_NAME } as never)).rejects.toThrow(
      "Value cannot contain control, escape, bidirectional or zero-width characters"
    );

    expect(identityDAL.updateById).not.toHaveBeenCalled();
  });

  test("an unchanged empty name is let through", async () => {
    const { service, identityDAL } = createService({ identityName: "" });

    await service.updateIdentity({ ...buildDto(), name: "", hasDeleteProtection: true } as never);

    expect(identityDAL.updateById).toHaveBeenCalledWith(IDENTITY_ID, { name: "", hasDeleteProtection: true }, TX);
  });

  test("an empty name on its own is ignored, as before", async () => {
    const { service, identityDAL } = createService();

    await service.updateIdentity({ ...buildDto(), name: "" } as never);

    expect(identityDAL.updateById).not.toHaveBeenCalled();
  });
});
