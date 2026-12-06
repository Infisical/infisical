import { beforeEach, describe, expect, test, vi } from "vitest";

import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { Meter } from "@app/domains/platform/license/ce/module";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";

import { identityServiceFactory, TDeleteIdentityDTO } from "./identity-service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// Reads the instance config from the database; the routing under test does not depend on it.
vi.mock("../super-admin/super-admin-fns", () => ({
  validateIdentityUpdateForSuperAdminPrivileges: vi.fn().mockResolvedValue(undefined)
}));

const ORG_ID = "org-1";
const PARENT_ORG_ID = "parent-org";
const IDENTITY_ID = "identity-1";

const buildDto = (): TDeleteIdentityDTO =>
  ({
    actor: { principal: { type: "user", id: "actor-1" }, org: { id: ORG_ID, shouldUseNewPrivilegeSystem: true } },
    id: IDENTITY_ID
  }) as unknown as TDeleteIdentityDTO;

const createService = ({
  identityOrgId,
  projectId = null,
  isMember = true
}: {
  identityOrgId: string | null;
  projectId?: string | null;
  isMember?: boolean;
}) => {
  const identity = identityOrgId
    ? Identity.restore({
        id: IDENTITY_ID,
        name: "ci-bot",
        orgId: identityOrgId,
        projectId,
        hasDeleteProtection: false,
        authMethod: null,
        createdAt: new Date(),
        updatedAt: new Date()
      })
    : null;
  const usageMeteringService = new FakeUsageMeteringService();
  const removeIdentityFromOrg = vi.fn().mockResolvedValue(undefined);
  const deleteOwnedOrgIdentity = vi.fn().mockResolvedValue({ id: IDENTITY_ID, orgId: ORG_ID });

  const service = identityServiceFactory({
    membershipIdentityDAL: {
      getIdentityById: vi
        .fn()
        .mockResolvedValue(
          isMember && identity
            ? { scopeOrgId: ORG_ID, roles: [{ role: "member" }], identity: identity.toJSON() }
            : undefined
        )
    } as never,
    membershipIdentityService: { removeIdentityFromOrg },
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(
          ActorPermission.of({ rules: [{ action: "manage", subject: "all" }] as never, usesNewPrivilegeSystem: true })
        ),
      getOrgPermissionByRoles: vi.fn().mockResolvedValue([{ permission: Permission.fromRules({ rules: [] }) }])
    } as never,
    usageMeteringService,
    instanceConfigService: new FakeInstanceConfigService(),
    machineIdentityService: { deleteOwnedOrgIdentity, findById: vi.fn().mockResolvedValue(identity) }
  });

  return { service, removeIdentityFromOrg, deleteOwnedOrgIdentity, usageMeteringService };
};

describe("deleteIdentity", () => {
  beforeEach(() => vi.clearAllMocks());

  test("an identity the actor's org owns is deleted by the Machine Identities domain", async () => {
    const { service, deleteOwnedOrgIdentity, removeIdentityFromOrg } = createService({ identityOrgId: ORG_ID });

    await service.deleteIdentity(buildDto());

    expect(deleteOwnedOrgIdentity).toHaveBeenCalledWith({ actor: buildDto().actor, identityId: IDENTITY_ID });
    expect(removeIdentityFromOrg).not.toHaveBeenCalled();
  });

  test("a parent org's identity is only removed from the org, and the identity meters move", async () => {
    const { service, deleteOwnedOrgIdentity, removeIdentityFromOrg, usageMeteringService } = createService({
      identityOrgId: PARENT_ORG_ID
    });

    const removed = await service.deleteIdentity(buildDto());

    expect(removed).toMatchObject({ id: IDENTITY_ID, orgId: ORG_ID });
    expect(removeIdentityFromOrg).toHaveBeenCalledWith({ identityId: IDENTITY_ID, orgId: ORG_ID });
    expect(deleteOwnedOrgIdentity).not.toHaveBeenCalled();
    expect(usageMeteringService.emitted).toEqual([
      [ORG_ID, Meter.Identities],
      [ORG_ID, Meter.SecretIdentities],
      [ORG_ID, Meter.PamIdentities]
    ]);
  });

  test("a parent org's project identity is refused", async () => {
    const { service, removeIdentityFromOrg } = createService({ identityOrgId: PARENT_ORG_ID, projectId: "p-1" });

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow("Identity is managed by project");
    expect(removeIdentityFromOrg).not.toHaveBeenCalled();
  });

  test("an identity that is not a member of the actor's org is not found", async () => {
    const { service, removeIdentityFromOrg } = createService({ identityOrgId: PARENT_ORG_ID, isMember: false });

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow(`Failed to find identity with id ${IDENTITY_ID}`);
    expect(removeIdentityFromOrg).not.toHaveBeenCalled();
  });

  test("an identity that does not exist is not found", async () => {
    const { service } = createService({ identityOrgId: null });

    await expect(service.deleteIdentity(buildDto())).rejects.toThrow(`Failed to find identity with id ${IDENTITY_ID}`);
  });
});
