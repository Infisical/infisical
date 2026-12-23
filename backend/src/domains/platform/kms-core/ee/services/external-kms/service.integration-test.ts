import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import {
  KmsAwsCredentialType,
  KmsAzureCredentialType,
  KmsProviders
} from "@app/ee/services/external-kms/providers/model";

import { ProjectKeyStore } from "../../../ce/data-access/project-key-store";
import { KmsCoreModule, KmsDataKey, KmsType } from "../../../ce/module";
import { rootKeyTestEnv } from "../../../ce/testing/root-key-fixture";
import { ExternalKmsEeModule } from "../../external-kms-module";
import { KmsCoreEeModule } from "../../module";
import { FakeExternalKmsProviders } from "../../testing/fake-external-kms-providers";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const awsInputs = {
  type: KmsProviders.Aws,
  inputs: {
    credential: { type: KmsAwsCredentialType.AccessKey, data: { accessKey: "AKIA", secretKey: "secret" } },
    awsRegion: "us-east-1",
    kmsKeyId: "arn:aws:kms:us-east-1:000000000000:key/fake"
  }
};

const azureCredential = (clientSecret: string) => ({
  type: KmsAzureCredentialType.ClientSecret,
  data: {
    tenantId: "11111111-2222-4333-8444-555555555555",
    clientId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    clientSecret
  }
});

const azureInputs = {
  type: KmsProviders.Azure,
  inputs: {
    credential: azureCredential("azure-client-secret-value"),
    vaultBaseUrl: "https://my-vault.vault.azure.net",
    keyName: "infisical-kms"
  }
};

describe("External KMS keys on Postgres", () => {
  const h = setupIntegration();

  const build = async () => {
    const fake = new FakeExternalKmsProviders();
    const hsmConfig = {
      isHsmConfigured: false,
      HSM_PIN: undefined,
      HSM_SLOT: 0,
      HSM_LIB_PATH: undefined,
      HSM_KEY_LABEL: undefined
    };
    const ee = await KmsCoreEeModule.create({
      hsmConfig,
      isHsmEntitled: () => false,
      providers: fake.providers
    });
    const core = await KmsCoreModule.create({
      db: h.db,
      readKnex: () => h.db,
      env: rootKeyTestEnv(),
      hooks: ee.hooks,
      isFipsEnabled: () => false,
      skipRotationState: true
    });
    const { externalKmsService } = new ExternalKmsEeModule({
      db: h.db,
      readKnex: () => h.db,
      kmsDataKeyService: core.kmsDataKeyService,
      providers: fake.providers
    });
    return { fake, module: core, externalKmsService };
  };

  test("should store an external key with its provider config, encrypted with the org data key", async () => {
    // Setup
    const tn = await h.newTenant();
    const { externalKmsService } = await build();

    // Action
    const created = await externalKmsService.create({
      orgId: tn.org.id,
      name: "aws-key",
      provider: awsInputs
    });

    // Assert
    const stored = await h.db(TableName.ExternalKms).where({ kmsKeyId: created.id }).first();
    expect(stored?.provider).toBe(KmsProviders.Aws);
    expect(stored?.encryptedProviderInputs.toString()).not.toContain("secret");
    expect((await externalKmsService.getById(created.id)).external.providerInput).toMatchObject({
      awsRegion: "us-east-1"
    });
  });

  test("should store nothing when the provider refuses the connection", async () => {
    // Setup
    const tn = await h.newTenant();
    const { fake, externalKmsService } = await build();
    fake.failValidation = true;

    // Action
    const result = externalKmsService.create({ orgId: tn.org.id, name: "refused", provider: awsInputs });

    // Assert
    await expect(result).rejects.toThrow("AWS error: connection refused");
    expect(await h.db(TableName.KmsKey).where({ orgId: tn.org.id, name: "refused" }).first()).toBeUndefined();
  });

  test("should remove the external config with its key", async () => {
    // Setup
    const tn = await h.newTenant();
    const { externalKmsService } = await build();
    const created = await externalKmsService.create({
      orgId: tn.org.id,
      name: "short-lived",
      provider: awsInputs
    });

    // Action
    await externalKmsService.delete(created.id);

    // Assert
    expect(await h.db(TableName.ExternalKms).where({ kmsKeyId: created.id }).first()).toBeUndefined();
  });

  test("should keep a project's data readable after switching to an external key and back", async () => {
    // Setup
    const tn = await h.newTenant();
    const { module, externalKmsService } = await build();
    const external = await externalKmsService.create({
      orgId: tn.org.id,
      name: "project-key",
      provider: awsInputs
    });
    const cipher = await module.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: tn.project.id
    });
    const blob = cipher.encryptor({ plainText: Buffer.from("portable") }).cipherTextBlob;

    // Action
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.External, kmsId: external.id }
    });
    const onExternal = await module.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: tn.project.id
    });
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.Internal }
    });
    const backOnInternal = await module.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: tn.project.id
    });

    // Assert
    expect(onExternal.decryptor({ cipherTextBlob: blob }).toString()).toBe("portable");
    expect(backOnInternal.decryptor({ cipherTextBlob: blob }).toString()).toBe("portable");
  });

  test("should store an Azure key with its configuration, encrypted with the org data key", async () => {
    // Setup
    const tn = await h.newTenant();
    const { externalKmsService } = await build();

    // Action
    const created = await externalKmsService.create({ orgId: tn.org.id, name: "azure-key", provider: azureInputs });

    // Assert
    const stored = await h.db(TableName.ExternalKms).where({ kmsKeyId: created.id }).first();
    expect(stored?.provider).toBe(KmsProviders.Azure);
    expect(stored?.encryptedProviderInputs.includes("azure-client-secret-value")).toBe(false);
    expect((await externalKmsService.getById(created.id)).external.providerInput).toEqual(azureInputs.inputs);
  });

  test("should keep a project's data readable after switching to an Azure key and back", async () => {
    // Setup
    const tn = await h.newTenant();
    const { module, externalKmsService } = await build();
    const external = await externalKmsService.create({ orgId: tn.org.id, name: "azure-key", provider: azureInputs });
    const cipher = await module.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: tn.project.id
    });
    const blob = cipher.encryptor({ plainText: Buffer.from("portable") }).cipherTextBlob;

    // Action
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.External, kmsId: external.id }
    });
    const onExternal = await module.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: tn.project.id
    });
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.Internal }
    });
    const backOnInternal = await module.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: tn.project.id
    });

    // Assert
    expect(onExternal.decryptor({ cipherTextBlob: blob }).toString()).toBe("portable");
    expect(backOnInternal.decryptor({ cipherTextBlob: blob }).toString()).toBe("portable");
  });

  test("should find the data key a project holds under an Azure key only while the project is on it", async () => {
    // Setup
    const tn = await h.newTenant();
    const { module, externalKmsService } = await build();
    const external = await externalKmsService.create({ orgId: tn.org.id, name: "azure-key", provider: azureInputs });
    const projectKeyStore = new ProjectKeyStore(poolStoreConnection(h.db));
    const before = await projectKeyStore.findWrappedDataKeys(external.id);

    // Action
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.External, kmsId: external.id }
    });
    const whileOnIt = await projectKeyStore.findWrappedDataKeys(external.id);
    const project = await h.db(TableName.Project).where({ id: tn.project.id }).first();
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.Internal }
    });

    // Assert
    expect(before).toEqual([]);
    expect(whileOnIt).toEqual([project?.kmsSecretManagerEncryptedDataKey]);
    expect(whileOnIt[0].length).toBeGreaterThan(0);
    expect(await projectKeyStore.findWrappedDataKeys(external.id)).toEqual([]);
  });

  test("should prove a changed Azure credential on the data key a project holds, and store it", async () => {
    // Setup
    const tn = await h.newTenant();
    const { module, fake, externalKmsService } = await build();
    const external = await externalKmsService.create({ orgId: tn.org.id, name: "azure-key", provider: azureInputs });
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.External, kmsId: external.id }
    });
    const project = await h.db(TableName.Project).where({ id: tn.project.id }).first();

    // Action
    await externalKmsService.update(external.id, {
      provider: { type: KmsProviders.Azure, inputs: { credential: azureCredential("rotated-secret-value") } }
    });

    // Assert
    expect(fake.azureUnwrapChecks).toEqual([project?.kmsSecretManagerEncryptedDataKey]);
    expect((await externalKmsService.getById(external.id)).external.providerInput).toEqual({
      ...azureInputs.inputs,
      credential: azureCredential("rotated-secret-value")
    });
  });

  test("should refuse another provider's inputs on an Azure key and leave the stored row unchanged", async () => {
    // Setup
    const tn = await h.newTenant();
    const { externalKmsService } = await build();
    const external = await externalKmsService.create({ orgId: tn.org.id, name: "azure-key", provider: azureInputs });
    const before = await h.db(TableName.ExternalKms).where({ kmsKeyId: external.id }).first();

    // Action
    const result = externalKmsService.update(external.id, { provider: awsInputs });

    // Assert
    await expect(result).rejects.toThrow("KMS provider mismatch. Expected aws, got azure");
    expect(await h.db(TableName.ExternalKms).where({ kmsKeyId: external.id }).first()).toEqual(before);
  });

  test("should hold no transaction open while it calls the provider", async () => {
    // Setup
    const tn = await h.newTenant();
    const { module, fake, externalKmsService } = await build();
    const external = await externalKmsService.create({
      orgId: tn.org.id,
      name: "watched",
      provider: awsInputs
    });
    const openTransactions: number[] = [];
    fake.onCall = async () => {
      const { rows } = (await h.db.raw(
        "SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'"
      )) as { rows: { open: number }[] };
      openTransactions.push(rows[0].open);
    };

    // Action
    await module.kmsDataKeyService.updateProjectSecretManagerKmsKey({
      projectId: tn.project.id,
      kms: { type: KmsType.External, kmsId: external.id }
    });
    await module.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: tn.project.id
    });

    // Assert
    expect(openTransactions.length).toBeGreaterThan(0);
    expect(openTransactions.every((open) => open === 0)).toBe(true);
  });
});
