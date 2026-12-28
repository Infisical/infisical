import { TExternalKmsService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";

import { externalKmsServiceFactory } from "./external-kms-service";
import { KmsProviders } from "./providers/model";

// KMS Core has no test double of its external KMS service that code outside the domain may import, so the three
// calls deleteById makes are stood in for here, over one key.
const setup = (provider: KmsProviders) => {
  const org = actorOrg();
  const kmsId = crypto.randomUUID();
  const state = { deleted: false };
  const details = { id: kmsId, orgId: org.id, name: "key", external: { provider, providerInput: {} } };
  const kmsKeyService = {
    findKeyById: async (id: string) => (id === kmsId && !state.deleted ? { id, orgId: org.id, isExternal: true } : null)
  } as unknown as TKmsKeyService;
  const externalKmsService = {
    getById: async () => details,
    delete: async () => {
      state.deleted = true;
      return details;
    }
  } as unknown as TExternalKmsService;
  const orgPermissionService = new FakeOrgPermissionService();
  const permission = { assert: vi.fn() };
  orgPermissionService.getOrgPermission = (async () => permission) as never;
  const service = externalKmsServiceFactory({
    kmsKeyService,
    externalKmsService,
    orgPermissionService,
    licenseService: new FakeLicenseService()
  });
  return { service, state, permission, kmsId, actor: actorContext({ principal: userPrincipal(), org }) };
};

describe("externalKmsServiceFactory.deleteById", () => {
  test("should refuse a key of another provider than the route's, and leave it in place", async () => {
    // Setup
    const { service, state, actor, kmsId } = setup(KmsProviders.Aws);

    // Action
    const result = service.deleteById({ actor, id: kmsId, expectedProvider: KmsProviders.Azure });

    // Assert
    await expect(result).rejects.toThrow(
      new BadRequestError({ message: "KMS provider mismatch. Expected azure, got aws" })
    );
    expect(state.deleted).toBe(false);
  });

  test.each([
    ["the route's provider", KmsProviders.Azure],
    ["no expected provider", undefined]
  ])("should delete a key with %s", async (_, expectedProvider) => {
    // Setup
    const { service, state, actor, kmsId } = setup(KmsProviders.Azure);

    // Action
    const deleted = await service.deleteById({ actor, id: kmsId, expectedProvider });

    // Assert
    expect(deleted.external.provider).toBe(KmsProviders.Azure);
    expect(state.deleted).toBe(true);
  });

  test("should refuse a caller who may not delete KMS keys before saying which provider the key uses", async () => {
    // Setup
    const { service, state, permission, actor, kmsId } = setup(KmsProviders.Aws);
    const denied = new ForbiddenRequestError({ message: "You may not delete KMS keys" });
    permission.assert.mockImplementation(() => {
      throw denied;
    });

    // Action
    const result = service.deleteById({ actor, id: kmsId, expectedProvider: KmsProviders.Azure });

    // Assert
    await expect(result).rejects.toBe(denied);
    expect(state.deleted).toBe(false);
  });
});
