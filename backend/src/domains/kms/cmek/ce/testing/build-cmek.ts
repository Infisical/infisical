import { randomUUID } from "node:crypto";

import { ProjectMembershipRole } from "@app/db/schemas";
import { FakeKmsPermissionService } from "@app/domains/kms/kms/ce/testing/fake-kms-permission-service";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KmsKeyUsage, TKmsKeyDetails, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";

import { CmekModule } from "../module";

type TNewKey = Partial<Parameters<TKmsKeyService["generateKmsKey"]>[0]> & { isDisabled?: boolean };

// The module on a real KMS Core over in-memory stores, one org and one project.
export const buildCmek = () => {
  const kmsCore = new FakeKmsCore();
  const kmsPermissionService = new FakeKmsPermissionService();
  const licenseService = new FakeLicenseService();
  const keyStore = new InMemoryKeyStore();
  const { kmsKeyService } = kmsCore;
  const module = new CmekModule({ keyStore, kmsKeyService, kmsPermissionService, licenseService });
  const orgId = randomUUID();
  const projectId = randomUUID();

  // Without a role the actor is in the org but not in the project.
  const newActor = (role?: ProjectMembershipRole, scope: { orgId?: string; projectId?: string } = {}) => {
    const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: scope.orgId ?? orgId }) });
    if (role) {
      kmsPermissionService.assignRole({ actorId: actor.principal.id, projectId: scope.projectId ?? projectId, role });
    }
    return actor;
  };

  const newKey = async ({ isDisabled = false, ...overrides }: TNewKey = {}): Promise<TKmsKeyDetails> => {
    const key = await kmsKeyService.generateKmsKey({
      orgId,
      projectId,
      name: `key-${randomUUID()}`,
      isReserved: false,
      keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
      encryptionAlgorithm: SymmetricKeyAlgorithm.AES_GCM_256,
      ...overrides
    });
    return isDisabled ? kmsKeyService.updateKeyAttributes(key.id, { isDisabled }) : key;
  };

  return {
    cmekKeysService: module.cmekKeysService,
    cmekCryptoService: module.cmekCryptoService,
    kmsKeyService,
    kmsPermissionService,
    licenseService,
    keyStore,
    orgId,
    projectId,
    newActor,
    newKey
  };
};
