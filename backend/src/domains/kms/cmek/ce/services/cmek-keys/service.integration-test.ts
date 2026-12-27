import { ProjectMembershipRole } from "@app/db/schemas";
import { FakeKmsPermissionService } from "@app/domains/kms/kms/ce/testing/fake-kms-permission-service";
import { RuleViolationError } from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { buildPostgresKmsCore } from "@app/domains/platform/kms-core/ce/testing/build-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";

import { CmekModule } from "../../module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const AES_KEY = {
  keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
  encryptionAlgorithm: SymmetricKeyAlgorithm.AES_GCM_256
} as const;

const importEntry = (name: string) => ({
  name,
  keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
  algorithm: SymmetricKeyAlgorithm.AES_GCM_256,
  keyMaterial: Buffer.alloc(32, 1).toString("base64")
});

describe("CmekKeysService on Postgres", () => {
  const h = setupIntegration();

  const setup = async () => {
    const tn = await h.newTenant();
    const { kmsKeyService } = await buildPostgresKmsCore(h.db);
    const actor = actorContext({ principal: userPrincipal({ id: tn.admin.id }), org: actorOrg({ id: tn.org.id }) });
    const kmsPermissionService = new FakeKmsPermissionService().assignRole({
      actorId: tn.admin.id,
      projectId: tn.project.id,
      role: ProjectMembershipRole.Admin
    });
    const { cmekKeysService } = new CmekModule({
      keyStore: new InMemoryKeyStore(),
      kmsKeyService,
      kmsPermissionService,
      licenseService: new FakeLicenseService()
    });
    const create = (name: string) => cmekKeysService.createCmek({ ...AES_KEY, projectId: tn.project.id, name, actor });
    const names = async () => {
      const { cmeks } = await cmekKeysService.listCmeks({ projectId: tn.project.id, actor });
      return cmeks.map((cmek) => cmek.name);
    };
    return { cmekKeysService, actor, projectId: tn.project.id, create, names };
  };

  const nameTaken = (name: string, projectId: string) =>
    new RuleViolationError({
      message: `A KMS key with the name "${name}" already exists for the project with ID "${projectId}"`
    });

  test("should refuse to create a key under a taken name", async () => {
    // Setup
    const { create, names, projectId } = await setup();
    await create("payments");

    // Action
    const result = create("payments");

    // Assert
    await expect(result).rejects.toEqual(nameTaken("payments", projectId));
    expect(await names()).toEqual(["payments"]);
  });

  test("should refuse to rename a key to a taken name", async () => {
    // Setup
    const { cmekKeysService, actor, create, names, projectId } = await setup();
    await create("payments");
    const key = await create("refunds");

    // Action
    const result = cmekKeysService.updateCmek({ keyId: key.id, name: "payments", actor });

    // Assert
    await expect(result).rejects.toEqual(nameTaken("payments", projectId));
    expect(await names()).toEqual(["payments", "refunds"]);
  });

  test("should report a taken name in a bulk import and import the rest", async () => {
    // Setup
    const { cmekKeysService, actor, create, names, projectId } = await setup();
    await create("payments");

    // Action
    const result = await cmekKeysService.bulkImportKeys({
      projectId,
      keys: [importEntry("payments"), importEntry("refunds"), importEntry("refunds")],
      actor
    });

    // Assert
    expect(result.keys.map((key) => key.name)).toEqual(["refunds"]);
    expect(result.errors).toEqual([
      { name: "payments", message: 'A key with the name "payments" already exists in this project' },
      { name: "refunds", message: 'A key with the name "refunds" already exists in this project' }
    ]);
    expect(await names()).toEqual(["payments", "refunds"]);
  });
});
