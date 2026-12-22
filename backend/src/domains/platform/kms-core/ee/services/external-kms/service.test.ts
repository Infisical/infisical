import {
  DependencyTimeoutError,
  ExternalSystemError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import {
  KmsAwsCredentialType,
  KmsAzureCredentialType,
  KmsGcpCredentialType,
  KmsProviders
} from "@app/ee/services/external-kms/providers/model";

import { KmsKey } from "../../../ce/models/kms-key";
import { KmsDataKey, KmsType } from "../../../ce/services/data-key/service";
import { FakeKmsCore } from "../../../ce/testing/fake-kms-core";
import { ExternalKmsProviderInputsVersion } from "../../models/aws-provider-inputs";
import { FakeExternalKmsProviders } from "../../testing/fake-external-kms-providers";
import { ExternalKeyCipherService } from "../external-key-cipher/service";
import { ExternalKmsService } from "./service";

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

const gcpInputs = {
  type: KmsProviders.Gcp,
  inputs: {
    credential: {
      type: KmsGcpCredentialType.ServiceAccount,
      project_id: "project",
      private_key_id: "key-id",
      private_key: "private-key",
      client_email: "kms@project.iam.gserviceaccount.com",
      client_id: "1234567890",
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
      auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
      client_x509_cert_url: "https://www.googleapis.com/robot/v1/metadata/x509/kms",
      universe_domain: "googleapis.com"
    },
    gcpRegion: "us-east1",
    keyName: "projects/project/locations/us-east1/keyRings/ring/cryptoKeys/key"
  }
};

const azureCredential = (clientSecret = "client-secret-value") => ({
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
    credential: azureCredential(),
    vaultBaseUrl: "https://my-vault.vault.azure.net",
    keyName: "infisical-kms"
  }
};

const setup = () => {
  const fake = new FakeExternalKmsProviders();
  const core = new FakeKmsCore({ hooks: { externalKms: new ExternalKeyCipherService(fake.providers) } });
  const service = new ExternalKmsService(
    core.memory.transactionRunner,
    core.memory.stores,
    fake.providers,
    core.kmsDataKeyService
  );
  const orgId = crypto.randomUUID();
  const openStoredInputs = async (kmsId: string) => {
    const key = await core.memory.kmsKeyStore.findById(kmsId);
    const orgCipher = await core.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const encrypted = key?.externalRef()?.encryptedProviderInputs as Buffer;
    return JSON.parse(orgCipher.decryptor({ cipherTextBlob: encrypted }).toString()) as Record<string, unknown>;
  };
  const storedBytes = async (kmsId: string) =>
    Buffer.from((await core.memory.kmsKeyStore.findById(kmsId))?.externalRef()?.encryptedProviderInputs as Buffer);
  return { core, fake, service, orgId, openStoredInputs, storedBytes };
};

describe("ExternalKmsService", () => {
  test("should store a new key with its provider inputs encrypted under the org data key", async () => {
    // Setup
    const { service, orgId, openStoredInputs } = setup();

    // Action
    const created = await service.create({ orgId, name: "AWS Key", provider: awsInputs });

    // Assert
    expect(created).toMatchObject({ name: "aws-key", orgId, external: { provider: KmsProviders.Aws } });
    expect(await openStoredInputs(created.id)).toMatchObject({ awsRegion: "us-east-1" });
  });

  test("should store nothing when the provider refuses the connection", async () => {
    // Setup
    const { service, fake, core, orgId } = setup();
    fake.failValidation = true;

    // Action
    const result = service.create({ orgId, name: "refused", provider: awsInputs });

    // Assert
    await expect(result).rejects.toThrow("AWS error: connection refused");
    expect(await core.memory.kmsKeyStore.find({ orgId, name: "refused" })).toEqual([]);
  });

  test("should validate changed provider inputs and store them encrypted again", async () => {
    // Setup
    const { service, orgId, openStoredInputs } = setup();
    const created = await service.create({ orgId, name: "aws-key", provider: awsInputs });

    // Action
    const updated = await service.update(created.id, {
      description: "moved",
      provider: { type: KmsProviders.Aws, inputs: { awsRegion: "eu-west-1" } }
    });

    // Assert
    expect(updated).toMatchObject({ description: "moved", external: { providerInput: { awsRegion: "eu-west-1" } } });
    expect(await openStoredInputs(created.id)).toMatchObject({
      awsRegion: "eu-west-1",
      kmsKeyId: awsInputs.inputs.kmsKeyId
    });
  });

  test("should read a key by id and by name, and answer not found for an internal key", async () => {
    // Setup
    const { service, core, orgId } = setup();
    const created = await service.create({ orgId, name: "by-name", provider: awsInputs });
    const internal = await core.kmsKeyService.generateKmsKey({ orgId, name: "internal-one" });

    // Action
    const byId = await service.getById(created.id);
    const byName = await service.getByName(orgId, "by-name");
    const results = [service.getById(internal.id), service.getByName(orgId, "internal-one")];

    // Assert
    expect(byId.id).toBe(created.id);
    expect(byName.id).toBe(created.id);
    await expect(results[0]).rejects.toThrow(`External KMS with ID '${internal.id}' not found`);
    await expect(results[1]).rejects.toThrow("External KMS with name 'internal-one' not found");
  });

  test("should list only the org's external keys, and delete one with its config", async () => {
    // Setup
    const { service, core, orgId } = setup();
    const created = await service.create({ orgId, name: "listed", provider: awsInputs });
    await core.kmsKeyService.generateKmsKey({ orgId, name: "internal-one" });

    // Action
    const listed = await service.list(orgId);
    await service.delete(created.id);

    // Assert
    expect(listed.map((key) => [key.name, key.externalKms.provider])).toEqual([["listed", KmsProviders.Aws]]);
    expect(await core.memory.kmsKeyStore.findById(created.id)).toBeNull();
  });

  test("should list GCP keys through the provider", async () => {
    // Setup
    const { service } = setup();

    // Action
    const keys = await service.fetchGcpKeys({ credential: {}, gcpRegion: "us-east1" });

    // Assert
    expect(keys).toEqual({ keys: ["fake-key"] });
  });
});

const assumeRole = (externalId?: string, assumeRoleArn = "arn:aws:iam::123456789012:role/kms") => ({
  credential: { type: KmsAwsCredentialType.AssumeRole, data: { assumeRoleArn, externalId } },
  awsRegion: "us-east-1",
  kmsKeyId: "key-1"
});

const sentExternalIds = (fake: FakeExternalKmsProviders) =>
  fake.awsInputs.map(
    (inputs) => (inputs as { credential: { data: { externalId?: string } } }).credential.data.externalId
  );

// Rows saved before the external ID had to be the organization ID.
const seedLegacyKey = async (ctx: ReturnType<typeof setup>, inputs: ReturnType<typeof assumeRole>) => {
  const orgCipher = await ctx.core.kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.Organization,
    orgId: ctx.orgId
  });
  const key = KmsKey.createExternal({
    orgId: ctx.orgId,
    name: "legacy",
    provider: KmsProviders.Aws,
    encryptedProviderInputs: orgCipher.encryptor({ plainText: Buffer.from(JSON.stringify(inputs)) }).cipherTextBlob,
    providerInputsVersion: ExternalKmsProviderInputsVersion.Legacy
  });
  await ctx.core.memory.kmsKeyStore.insert(key);
  return key;
};

const storedVersion = async (ctx: ReturnType<typeof setup>, kmsId: string) =>
  (await ctx.core.memory.kmsKeyStore.findById(kmsId))?.externalRef()?.providerInputsVersion;

describe("ExternalKmsService.create", () => {
  test("should bind a new key's external ID to the organization and store it on the current rules", async () => {
    // Setup
    const ctx = setup();

    // Action
    const created = await ctx.service.create({
      orgId: ctx.orgId,
      name: "aws",
      provider: { type: KmsProviders.Aws, inputs: assumeRole() }
    });

    // Assert
    expect(sentExternalIds(ctx.fake)).toEqual([ctx.orgId]);
    expect(await ctx.openStoredInputs(created.id)).toMatchObject({ credential: { data: { externalId: ctx.orgId } } });
    expect(await storedVersion(ctx, created.id)).toBe(ExternalKmsProviderInputsVersion.OrgBoundExternalId);
    expect(created.external.hasLegacyExternalId).toBe(false);
  });

  test("should refuse a new key whose external ID is not the organization ID, without calling AWS", async () => {
    // Setup
    const ctx = setup();
    const otherProjectId = crypto.randomUUID();

    // Action
    const result = ctx.service.create({
      orgId: ctx.orgId,
      name: "aws",
      provider: { type: KmsProviders.Aws, inputs: assumeRole(otherProjectId) }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(ctx.fake.awsInputs).toEqual([]);
    expect(await ctx.core.memory.kmsKeyStore.find({ orgId: ctx.orgId, name: "aws" })).toEqual([]);
  });
});

describe("ExternalKmsService.update", () => {
  test("should keep a legacy key's external ID while its credential is unchanged, and flag it", async () => {
    // Setup
    const ctx = setup();
    const key = await seedLegacyKey(ctx, assumeRole("customer-chosen-123"));

    // Action
    const updated = await ctx.service.update(key.id, {
      provider: { type: KmsProviders.Aws, inputs: { awsRegion: "us-west-2" } }
    });

    // Assert
    expect(sentExternalIds(ctx.fake)).toEqual(["customer-chosen-123"]);
    expect(await storedVersion(ctx, key.id)).toBe(ExternalKmsProviderInputsVersion.Legacy);
    expect(await ctx.openStoredInputs(key.id)).toMatchObject({ awsRegion: "us-west-2" });
    expect(updated.external.hasLegacyExternalId).toBe(true);
  });

  test("should refuse a role change on a legacy key that keeps its custom external ID, without calling AWS", async () => {
    // Setup
    const ctx = setup();
    const key = await seedLegacyKey(ctx, assumeRole("customer-chosen-123"));

    // Action
    const result = ctx.service.update(key.id, {
      provider: {
        type: KmsProviders.Aws,
        inputs: assumeRole("customer-chosen-123", "arn:aws:iam::210987654321:role/x")
      }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(ctx.fake.awsInputs).toEqual([]);
    expect(await storedVersion(ctx, key.id)).toBe(ExternalKmsProviderInputsVersion.Legacy);
  });

  test("should move a legacy key to the current rules when its role changes", async () => {
    // Setup
    const ctx = setup();
    const key = await seedLegacyKey(ctx, assumeRole("customer-chosen-123"));

    // Action
    const updated = await ctx.service.update(key.id, {
      provider: { type: KmsProviders.Aws, inputs: assumeRole(ctx.orgId, "arn:aws:iam::210987654321:role/x") }
    });

    // Assert
    expect(sentExternalIds(ctx.fake)).toEqual([ctx.orgId]);
    expect(await storedVersion(ctx, key.id)).toBe(ExternalKmsProviderInputsVersion.OrgBoundExternalId);
    expect(updated.external.hasLegacyExternalId).toBe(false);
  });

  test("should refuse to update a legacy key that sends another organization's project ID", async () => {
    // Setup
    const ctx = setup();
    const foreignProjectId = crypto.randomUUID();
    ctx.core.memory.platformRows.addProject(foreignProjectId, crypto.randomUUID());
    const key = await seedLegacyKey(ctx, assumeRole(foreignProjectId));

    // Action
    const result = ctx.service.update(key.id, {
      provider: { type: KmsProviders.Aws, inputs: { awsRegion: "us-west-2" } }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(ctx.fake.awsInputs).toEqual([]);
  });

  test("should refuse a legacy external ID that another organization's project takes while the update is checked", async () => {
    // Setup
    const ctx = setup();
    const takenMeanwhile = crypto.randomUUID();
    const key = await seedLegacyKey(ctx, assumeRole(takenMeanwhile));
    ctx.fake.onCall = async () => {
      ctx.fake.onCall = undefined;
      ctx.core.memory.platformRows.addProject(takenMeanwhile, crypto.randomUUID());
    };

    // Action
    const result = ctx.service.update(key.id, {
      provider: { type: KmsProviders.Aws, inputs: { awsRegion: "us-west-2" } }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(await ctx.openStoredInputs(key.id)).toMatchObject({ awsRegion: "us-east-1" });
  });

  test("should refuse with a conflict when the provider inputs changed while the update was being checked", async () => {
    // Setup
    const ctx = setup();
    const key = await seedLegacyKey(ctx, assumeRole("customer-chosen-123"));
    ctx.fake.onCall = async () => {
      ctx.fake.onCall = undefined;
      const current = (await ctx.core.memory.kmsKeyStore.findForUpdate(key.id)) as KmsKey;
      current.replaceProviderInputs(Buffer.from("written-meanwhile"), 2, current);
      await ctx.core.memory.kmsKeyStore.save(current);
    };

    // Action
    const result = ctx.service.update(key.id, {
      provider: { type: KmsProviders.Aws, inputs: { awsRegion: "us-west-2" } }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    const stored = await ctx.core.memory.kmsKeyStore.findById(key.id);
    expect(stored?.externalRef()?.encryptedProviderInputs).toEqual(Buffer.from("written-meanwhile"));
  });
});

describe("ExternalKmsService.create with the caller's limit", () => {
  const capAt = (rootOrgId: string, max: number) => {
    const counts: number[] = [];
    return {
      counts,
      countCap: {
        rootOrgId,
        assertWithin: (used: number) => {
          counts.push(used);
          if (used + 1 > max) throw new RuleViolationError({ name: "ResourceLimitExceeded", message: "at cap" });
        }
      }
    };
  };

  test("should refuse past the limit before reaching AWS, counting external keys across the org tree, and store nothing", async () => {
    // Setup
    const { service, core, orgId, fake } = setup();
    const subOrgId = crypto.randomUUID();
    core.memory.kmsKeyStore.placeOrg(subOrgId, orgId);
    await service.create({ orgId, name: "root-key", provider: awsInputs });
    await service.create({ orgId: subOrgId, name: "sub-key", provider: awsInputs });
    const { counts, countCap } = capAt(orgId, 2);
    const awsClientsBefore = fake.awsInputs.length;

    // Action
    const result = service.create({ orgId, name: "third", provider: awsInputs, countCap });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "ResourceLimitExceeded" });
    expect(counts).toEqual([2]);
    expect(fake.awsInputs).toHaveLength(awsClientsBefore);
    expect(await core.memory.kmsKeyStore.find({ orgId, name: "third" })).toEqual([]);
  });

  test("should store a key up to the limit, not counting other orgs' keys", async () => {
    // Setup
    const { service, core, orgId } = setup();
    await service.create({ orgId, name: "first", provider: awsInputs });
    await service.create({ orgId: crypto.randomUUID(), name: "elsewhere", provider: awsInputs });
    const { counts, countCap } = capAt(orgId, 2);

    // Action
    await service.create({ orgId, name: "second", provider: awsInputs, countCap });

    // Assert
    expect(counts).toEqual([1]);
    expect(await core.memory.kmsKeyStore.find({ orgId, isExternal: true })).toHaveLength(2);
  });

  test("should not count without a limit", async () => {
    // Setup
    const { service, core, orgId } = setup();
    const count = vi.spyOn(core.memory.kmsKeyStore, "countExternalInOrgTree");

    // Action
    await service.create({ orgId, name: "key", provider: awsInputs });

    // Assert
    expect(count).not.toHaveBeenCalled();
  });
});

describe("ExternalKmsService.create for Azure Key Vault", () => {
  test("should store the checked inputs with the vault URL normalized, on the current rules", async () => {
    // Setup
    const ctx = setup();

    // Action
    const created = await ctx.service.create({
      orgId: ctx.orgId,
      name: "azure",
      provider: {
        type: KmsProviders.Azure,
        inputs: { ...azureInputs.inputs, vaultBaseUrl: "https://My-Vault.vault.azure.net/", keyName: " infisical-kms " }
      }
    });

    // Assert
    expect(created.external).toMatchObject({ provider: KmsProviders.Azure, hasLegacyExternalId: false });
    expect(await ctx.openStoredInputs(created.id)).toEqual(azureInputs.inputs);
    expect(ctx.fake.azureClients).toEqual([{ inputs: azureInputs.inputs }]);
    expect(await storedVersion(ctx, created.id)).toBe(2);
  });

  test("should store nothing when Azure refuses the connection", async () => {
    // Setup
    const ctx = setup();
    ctx.fake.failValidation = true;

    // Action
    const result = ctx.service.create({ orgId: ctx.orgId, name: "refused", provider: azureInputs });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Azure error: connection refused" }));
    expect(await ctx.core.memory.kmsKeyStore.find({ orgId: ctx.orgId, name: "refused" })).toEqual([]);
  });

  test.each([
    ["a refusal", new RuleViolationError({ message: "The client secret has expired." })],
    ["Azure not answering", new ExternalSystemError({ message: "Azure Key Vault did not answer." })],
    ["a timeout", new DependencyTimeoutError({ message: "Azure Key Vault took too long to answer." })]
  ])("should pass on %s the client already worded, with its kind and message", async (_, worded) => {
    // Setup
    const ctx = setup();
    ctx.fake.onCall = () => Promise.reject(worded);

    // Action
    const result = ctx.service.create({ orgId: ctx.orgId, name: "worded", provider: azureInputs });

    // Assert
    await expect(result).rejects.toBe(worded);
    expect(await ctx.core.memory.kmsKeyStore.find({ orgId: ctx.orgId, name: "worded" })).toEqual([]);
  });

  test("should refuse inputs that are not an Azure configuration without building a client", async () => {
    // Setup
    const ctx = setup();

    // Action
    const result = ctx.service.create({
      orgId: ctx.orgId,
      name: "wrong-shape",
      provider: { type: KmsProviders.Azure, inputs: awsInputs.inputs }
    });

    // Assert
    await expect(result).rejects.toThrow();
    expect(ctx.fake.azureClients).toEqual([]);
    expect(await ctx.core.memory.kmsKeyStore.find({ orgId: ctx.orgId, name: "wrong-shape" })).toEqual([]);
  });
});

describe("ExternalKmsService.create when the provider fails without wording it", () => {
  test.each([
    ["AWS", awsInputs],
    ["GCP", gcpInputs],
    ["Azure", azureInputs]
  ])("should refuse with the %s error as a rule violation", async (label, provider) => {
    // Setup
    const ctx = setup();
    ctx.fake.failValidation = true;

    // Action
    const result = ctx.service.create({ orgId: ctx.orgId, name: "refused", provider });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: `${label} error: connection refused` }));
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
  });
});

// Counts the validateConnection calls of every Azure client built from here on.
const watchAzureConnectionChecks = (fake: FakeExternalKmsProviders) => {
  const checks = { validateConnection: 0 };
  const build = fake.providers.azure;
  vi.spyOn(fake.providers, "azure").mockImplementation(async (args) => {
    const client = await build(args);
    const { validateConnection } = client;
    client.validateConnection = () => {
      checks.validateConnection += 1;
      return validateConnection();
    };
    return client;
  });
  return checks;
};

const createAzureKey = async (ctx: ReturnType<typeof setup>) => {
  const created = await ctx.service.create({ orgId: ctx.orgId, name: "azure", provider: azureInputs });
  const before = {
    bytes: await ctx.storedBytes(created.id),
    clients: ctx.fake.azureClients.length,
    calls: ctx.fake.calls
  };
  return { created, before };
};

// The project's data key ends up wrapped by the external key, through the same hook the server uses.
const switchProjectTo = async (ctx: ReturnType<typeof setup>, kmsId: string) => {
  const projectId = crypto.randomUUID();
  ctx.core.memory.platformRows.addProject(projectId, ctx.orgId);
  await ctx.core.kmsDataKeyService.updateProjectSecretManagerKmsKey({
    projectId,
    kms: { type: KmsType.External, kmsId }
  });
  return ctx.core.memory.platformRows.projects.get(projectId)?.kmsSecretManagerEncryptedDataKey as Buffer;
};

describe("ExternalKmsService.update for Azure Key Vault", () => {
  test.each([
    ["an empty configuration", {}],
    ["no configuration", undefined]
  ])("should rename and describe a key sent with %s without reaching Azure", async (_, inputs) => {
    // Setup
    const ctx = setup();
    const { created, before } = await createAzureKey(ctx);
    ctx.fake.failValidation = true;

    // Action
    const updated = await ctx.service.update(created.id, {
      name: "renamed",
      description: "moved teams",
      provider: { type: KmsProviders.Azure, inputs }
    });

    // Assert
    expect(updated).toMatchObject({ name: "renamed", description: "moved teams" });
    expect([ctx.fake.azureClients.length, ctx.fake.calls]).toEqual([before.clients, before.calls]);
    expect(await ctx.openStoredInputs(created.id)).toEqual(azureInputs.inputs);
    expect(await storedVersion(ctx, created.id)).toBe(2);
  });

  test("should replace the credential alone, keeping the vault and key, after checking it against Azure", async () => {
    // Setup
    const ctx = setup();
    const { created, before } = await createAzureKey(ctx);
    const expected = { ...azureInputs.inputs, credential: azureCredential("rotated-secret") };

    // Action
    const updated = await ctx.service.update(created.id, {
      provider: { type: KmsProviders.Azure, inputs: { credential: azureCredential("rotated-secret") } }
    });

    // Assert
    expect(updated.external.providerInput).toEqual(expected);
    expect(await ctx.openStoredInputs(created.id)).toEqual(expected);
    expect(ctx.fake.azureClients.slice(before.clients)).toEqual([{ inputs: expected }]);
    expect(ctx.fake.calls).toBe(before.calls + 1);
  });

  test("should keep the stored credential when Azure refuses the new one", async () => {
    // Setup
    const ctx = setup();
    const { created, before } = await createAzureKey(ctx);
    ctx.fake.failValidation = true;

    // Action
    const result = ctx.service.update(created.id, {
      provider: { type: KmsProviders.Azure, inputs: { credential: azureCredential("wrong-secret") } }
    });

    // Assert
    await expect(result).rejects.toThrow("Azure error: connection refused");
    expect(await ctx.storedBytes(created.id)).toEqual(before.bytes);
  });

  test("should refuse another key name without reaching Azure, and leave the key unchanged", async () => {
    // Setup
    const ctx = setup();
    const { created, before } = await createAzureKey(ctx);

    // Action
    const result = ctx.service.update(created.id, {
      name: "renamed",
      provider: { type: KmsProviders.Azure, inputs: { keyName: "another-key", credential: azureCredential() } }
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "The key of an Azure Key Vault KMS can't be changed, because projects are encrypted with key 'infisical-kms'. To use another key, add a new external KMS and switch each project to it."
      })
    );
    expect([ctx.fake.azureClients.length, ctx.fake.calls]).toEqual([before.clients, before.calls]);
    expect(await ctx.storedBytes(created.id)).toEqual(before.bytes);
    expect((await ctx.core.memory.kmsKeyStore.findById(created.id))?.name).toBe("azure");
  });

  test("should accept the key name restated in another case and keep the stored one", async () => {
    // Setup
    const ctx = setup();
    const { created, before } = await createAzureKey(ctx);

    // Action
    const updated = await ctx.service.update(created.id, {
      provider: { type: KmsProviders.Azure, inputs: { keyName: "INFISICAL-KMS" } }
    });

    // Assert
    expect(updated.external.providerInput).toEqual(azureInputs.inputs);
    expect(await ctx.openStoredInputs(created.id)).toEqual(azureInputs.inputs);
    expect(ctx.fake.azureClients.slice(before.clients)).toEqual([{ inputs: azureInputs.inputs }]);
  });

  test("should refuse another vault sent without the credential, and leave the key unchanged", async () => {
    // Setup
    const ctx = setup();
    const { created, before } = await createAzureKey(ctx);

    // Action
    const result = ctx.service.update(created.id, {
      provider: { type: KmsProviders.Azure, inputs: { vaultBaseUrl: "https://restored-vault.vault.azure.net" } }
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "To change the vault of an Azure Key Vault KMS, send the credential, client secret included, in the same request."
      })
    );
    expect([ctx.fake.azureClients.length, ctx.fake.calls]).toEqual([before.clients, before.calls]);
    expect(await ctx.storedBytes(created.id)).toEqual(before.bytes);
  });

  test("should move to another vault when the credential comes with it, storing the URL normalized", async () => {
    // Setup
    const ctx = setup();
    const { created } = await createAzureKey(ctx);

    // Action
    await ctx.service.update(created.id, {
      provider: {
        type: KmsProviders.Azure,
        inputs: { vaultBaseUrl: "https://Restored-Vault.vault.azure.net/", credential: azureCredential() }
      }
    });

    // Assert
    expect(await ctx.openStoredInputs(created.id)).toEqual({
      ...azureInputs.inputs,
      vaultBaseUrl: "https://restored-vault.vault.azure.net"
    });
  });

  test.each(["https://my-vault.vault.azure.net/", "https://MY-VAULT.vault.azure.net"])(
    "should not count the same vault restated as %s as a change of vault",
    async (vaultBaseUrl) => {
      // Setup
      const ctx = setup();
      const { created } = await createAzureKey(ctx);

      // Action
      const updated = await ctx.service.update(created.id, {
        provider: { type: KmsProviders.Azure, inputs: { vaultBaseUrl } }
      });

      // Assert
      expect(updated.external.providerInput).toEqual(azureInputs.inputs);
      expect(await ctx.openStoredInputs(created.id)).toEqual(azureInputs.inputs);
    }
  );

  test("should prove a change by opening the data key a project already holds, not by a new wrap", async () => {
    // Setup
    const ctx = setup();
    const { created } = await createAzureKey(ctx);
    const wrappedProjectKey = await switchProjectTo(ctx, created.id);
    const checks = watchAzureConnectionChecks(ctx.fake);

    // Action
    await ctx.service.update(created.id, {
      provider: { type: KmsProviders.Azure, inputs: { credential: azureCredential("rotated-secret") } }
    });

    // Assert
    expect(ctx.fake.azureUnwrapChecks).toEqual([wrappedProjectKey]);
    expect(checks.validateConnection).toBe(0);
    expect(await ctx.openStoredInputs(created.id)).toMatchObject({ credential: azureCredential("rotated-secret") });
  });

  test("should prove a new credential on the data key of one project, and another vault on every project's", async () => {
    // Setup
    const ctx = setup();
    const { created } = await createAzureKey(ctx);
    const first = await switchProjectTo(ctx, created.id);
    const second = await switchProjectTo(ctx, created.id);

    // Action
    await ctx.service.update(created.id, {
      provider: { type: KmsProviders.Azure, inputs: { credential: azureCredential("rotated-secret") } }
    });
    const provenForCredential = [...ctx.fake.azureUnwrapChecks];
    ctx.fake.azureUnwrapChecks.length = 0;
    await ctx.service.update(created.id, {
      provider: {
        type: KmsProviders.Azure,
        inputs: { vaultBaseUrl: "https://restored-vault.vault.azure.net", credential: azureCredential() }
      }
    });

    // Assert
    expect(provenForCredential).toEqual([first]);
    expect(ctx.fake.azureUnwrapChecks).toEqual([first, second]);
  });

  test("should refuse another vault when a project started to use the key while that vault was checked", async () => {
    // Setup
    const ctx = setup();
    const { created } = await createAzureKey(ctx);
    await switchProjectTo(ctx, created.id);
    const bytes = await ctx.storedBytes(created.id);
    ctx.fake.onCall = async () => {
      ctx.fake.onCall = undefined;
      await switchProjectTo(ctx, created.id);
    };

    // Action
    const result = ctx.service.update(created.id, {
      provider: {
        type: KmsProviders.Azure,
        inputs: { vaultBaseUrl: "https://restored-vault.vault.azure.net", credential: azureCredential() }
      }
    });

    // Assert
    await expect(result).rejects.toThrow(
      new StateConflictError({
        message:
          "A project started to use this external KMS while Infisical checked the new vault, so the vault was left unchanged. Try again."
      })
    );
    expect(await ctx.storedBytes(created.id)).toEqual(bytes);
  });

  test.each<[string, (ctx: ReturnType<typeof setup>, kmsId: string) => Promise<unknown>]>([
    ["switch a project to the key", (ctx, kmsId) => switchProjectTo(ctx, kmsId)],
    [
      "store the first data key of a project on the key",
      (ctx, kmsId) => {
        const projectId = crypto.randomUUID();
        ctx.core.memory.platformRows.addProject(projectId, ctx.orgId, { kmsSecretManagerKeyId: kmsId });
        return ctx.core.kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });
      }
    ]
  ])("should refuse to %s when its inputs were replaced while the data key was wrapped", async (_name, write) => {
    // Setup
    const ctx = setup();
    const { created } = await createAzureKey(ctx);
    ctx.fake.onCall = async () => {
      ctx.fake.onCall = undefined;
      await ctx.service.update(created.id, {
        provider: { type: KmsProviders.Azure, inputs: { credential: azureCredential("rotated-secret") } }
      });
    };

    // Action
    const result = write(ctx, created.id);

    // Assert
    await expect(result).rejects.toThrow(
      new StateConflictError({
        message: `The external KMS with ID '${created.id}' was changed while this request was running. Retry the request.`
      })
    );
    expect(await ctx.core.memory.stores.projectKeyStore.findWrappedDataKeys(created.id)).toEqual([]);
  });

  test("should refuse a change that can no longer open the data key a project holds", async () => {
    // Setup
    const ctx = setup();
    const { created } = await createAzureKey(ctx);
    await switchProjectTo(ctx, created.id);
    const bytes = await ctx.storedBytes(created.id);
    ctx.fake.failValidation = true;

    // Action
    const result = ctx.service.update(created.id, {
      provider: {
        type: KmsProviders.Azure,
        inputs: { vaultBaseUrl: "https://other-vault.vault.azure.net", credential: azureCredential() }
      }
    });

    // Assert
    await expect(result).rejects.toThrow("Azure error: connection refused");
    expect(await ctx.storedBytes(created.id)).toEqual(bytes);
  });

  test("should prove a change with a wrap and unwrap when no project uses the key", async () => {
    // Setup
    const ctx = setup();
    const { created } = await createAzureKey(ctx);
    const elsewhere = await ctx.service.create({ orgId: ctx.orgId, name: "other-azure", provider: azureInputs });
    await switchProjectTo(ctx, elsewhere.id);
    const checks = watchAzureConnectionChecks(ctx.fake);

    // Action
    await ctx.service.update(created.id, {
      provider: { type: KmsProviders.Azure, inputs: { credential: azureCredential("rotated-secret") } }
    });

    // Assert
    expect(checks.validateConnection).toBe(1);
    expect(ctx.fake.azureUnwrapChecks).toEqual([]);
  });
});

describe("ExternalKmsService.update with another provider's inputs", () => {
  const providers = [awsInputs, gcpInputs, azureInputs];
  const pairs = providers.flatMap((stored) =>
    providers.filter((sent) => sent !== stored).map((sent) => [stored.type, sent.type, stored, sent] as const)
  );

  test.each(pairs)(
    "should refuse, on a key stored for %s, the complete inputs of %s without building any client",
    async (storedType, sentType, stored, sent) => {
      // Setup
      const ctx = setup();
      const created = await ctx.service.create({ orgId: ctx.orgId, name: "key", provider: stored });
      const bytes = await ctx.storedBytes(created.id);
      const built = (["aws", "gcp", "azure"] as const).map((name) => vi.spyOn(ctx.fake.providers, name));

      // Action
      const result = ctx.service.update(created.id, { name: "renamed", provider: sent });

      // Assert
      await expect(result).rejects.toThrow(
        new RuleViolationError({ message: `KMS provider mismatch. Expected ${sentType}, got ${storedType}` })
      );
      expect(built.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
      expect(await ctx.storedBytes(created.id)).toEqual(bytes);
      expect((await ctx.core.memory.kmsKeyStore.findById(created.id))?.name).toBe("key");
    }
  );
});

describe("ExternalKmsService.list", () => {
  test("should name each key's provider", async () => {
    // Setup
    const ctx = setup();
    await ctx.service.create({ orgId: ctx.orgId, name: "on-azure", provider: azureInputs });
    await ctx.service.create({ orgId: ctx.orgId, name: "on-gcp", provider: gcpInputs });

    // Action
    const listed = await ctx.service.list(ctx.orgId);

    // Assert
    expect(listed.map((key) => [key.name, key.externalKms.provider]).sort()).toEqual([
      ["on-azure", KmsProviders.Azure],
      ["on-gcp", KmsProviders.Gcp]
    ]);
  });
});
