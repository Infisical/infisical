import { randomUUID } from "node:crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";
import { FakeIdentityService } from "@app/domains/platform/machine-identities/ce/testing/fake-identity-service";

import { InstanceIdentityService } from "./service";

const arrange = async () => {
  const identityService = new FakeIdentityService();
  const orgId = randomUUID();
  const admin = Identity.create({ name: "deployer", orgId });
  const plain = Identity.create({ name: "deploy-reader", orgId });
  await identityService.identityStore.insert(admin);
  await identityService.identityStore.insert(plain);
  const instanceConfigService = new FakeInstanceConfigService({ settings: { adminIdentityIds: [admin.id] } });
  const service = new InstanceIdentityService(identityService, instanceConfigService);
  return { service, instanceConfigService, admin, plain };
};

describe("InstanceIdentityService.listIdentities", () => {
  test("should mark which of the identities matching the search are instance admins", async () => {
    // Setup
    const { service, admin, plain } = await arrange();

    // Action
    const { identities, total } = await service.listIdentities({ offset: 0, limit: 10, searchTerm: "deploy" });

    // Assert
    expect(total).toBe(2);
    expect(Object.fromEntries(identities.map((row) => [row.identity.id, row.isInstanceAdmin]))).toEqual({
      [admin.id]: true,
      [plain.id]: false
    });
  });
});

describe("InstanceIdentityService.revokeInstanceAdminAccess", () => {
  test("should take instance admin access away and return the identity", async () => {
    // Setup
    const { service, instanceConfigService, admin } = await arrange();

    // Action
    const identity = await service.revokeInstanceAdminAccess(admin.id);

    // Assert
    expect(identity.toJSON()).toMatchObject({ id: admin.id, name: "deployer" });
    expect(await instanceConfigService.isInstanceAdminIdentity(admin.id)).toBe(false);
  });

  test("should refuse an identity that is not an instance admin", async () => {
    // Setup
    const { service, plain } = await arrange();

    // Action
    const result = service.revokeInstanceAdminAccess(plain.id);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("should refuse an identity that does not exist", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.revokeInstanceAdminAccess(randomUUID());

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ name: "Identity", message: "Identity not found" }));
  });
});
