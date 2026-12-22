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

import { DataKey } from "../../../ce/models/data-key";
import { openProviderInputs, providerError } from "./provider-inputs";

const awsInputs = {
  credential: { type: KmsAwsCredentialType.AccessKey, data: { accessKey: "AKIA", secretKey: "secret" } },
  awsRegion: "us-east-1",
  kmsKeyId: "key-1"
};

const gcpInputs = {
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
};

const azureInputs = {
  credential: {
    type: KmsAzureCredentialType.ClientSecret,
    data: {
      tenantId: "11111111-2222-4333-8444-555555555555",
      clientId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      clientSecret: "client-secret-value"
    }
  },
  vaultBaseUrl: "https://my-vault.vault.azure.net",
  keyName: "infisical-kms"
};

const setup = () => {
  const orgCipher = DataKey.generate().toCipherPair();
  const refOf = (provider: string, inputs: unknown) => ({
    kmsKeyId: crypto.randomUUID(),
    orgId: crypto.randomUUID(),
    provider,
    encryptedProviderInputs: orgCipher.encryptor({ plainText: Buffer.from(JSON.stringify(inputs)) }).cipherTextBlob,
    providerInputsVersion: 2
  });
  return { orgCipher, refOf };
};

describe("openProviderInputs", () => {
  test.each([
    [KmsProviders.Aws, awsInputs],
    [KmsProviders.Gcp, gcpInputs],
    [KmsProviders.Azure, azureInputs]
  ])("should open the stored inputs of a key stored for %s as that provider's", (provider, inputs) => {
    // Setup
    const { orgCipher, refOf } = setup();

    // Action
    const opened = openProviderInputs(refOf(provider, inputs), orgCipher);

    // Assert
    expect(opened).toEqual({ type: provider, inputs });
  });

  test.each([
    [KmsProviders.Aws, azureInputs],
    [KmsProviders.Gcp, azureInputs],
    [KmsProviders.Azure, awsInputs],
    [KmsProviders.Azure, gcpInputs]
  ])("should refuse a key stored for %s whose inputs belong to another provider", (provider, inputs) => {
    // Setup
    const { orgCipher, refOf } = setup();

    // Action
    const open = () => openProviderInputs(refOf(provider, inputs), orgCipher);

    // Assert
    expect(open).toThrow();
  });

  test("should refuse a provider it does not know", () => {
    // Setup
    const { orgCipher, refOf } = setup();

    // Action
    const open = () => openProviderInputs(refOf("oracle", azureInputs), orgCipher);

    // Assert
    expect(open).toThrow(new RuleViolationError({ message: "Invalid KMS provider." }));
  });
});

describe("providerError", () => {
  test.each([
    ["a refusal", new RuleViolationError({ message: "The client secret has expired." })],
    ["the provider not answering", new ExternalSystemError({ message: "Azure Key Vault did not answer." })],
    ["a timeout", new DependencyTimeoutError({ message: "Azure Key Vault took too long to answer." })],
    ["a conflict", new StateConflictError({ name: "ExternalKmsRefused", message: "The key is disabled." })]
  ])("should return %s the client already worded as it is", (_, worded) => {
    // Action
    const error = providerError("Azure", worded, "Failed to validate Azure connection");

    // Assert
    expect(error).toBe(worded);
  });

  test("should word any other error as a rule violation that names the provider", () => {
    // Action
    const error = providerError("Azure", new Error("socket hang up"), "Failed to validate Azure connection");

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error.message).toBe("Azure error: socket hang up");
  });

  test("should fall back to the given sentence for something thrown that is not an error", () => {
    // Action
    const error = providerError("Azure", "boom", "Failed to validate Azure connection");

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error.message).toBe("Failed to validate Azure connection");
  });
});
