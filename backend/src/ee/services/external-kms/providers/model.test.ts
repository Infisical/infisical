import { describe, expect, test } from "vitest";

import {
  ExternalKmsAwsSchema,
  ExternalKmsAzureSchema,
  ExternalKmsInputSchema,
  ExternalKmsInputUpdateSchema,
  getAzureVaultBaseUrlProblem,
  KmsAwsCredentialType,
  KmsAzureCredentialType,
  KmsGcpCredentialType,
  KmsProviders,
  SanitizedExternalKmsAwsSchema,
  SanitizedExternalKmsAzureSchema,
  SanitizedExternalKmsConfigurationSchema
} from "./model";

describe("SanitizedExternalKmsAwsSchema (external-KMS read response)", () => {
  const awsAccessKeyInput = {
    credential: {
      type: KmsAwsCredentialType.AccessKey,
      data: {
        accessKey: "AKIAEXAMPLE",
        secretKey: "super-secret-value"
      }
    },
    awsRegion: "us-east-1",
    kmsKeyId: "key-123"
  };

  test("strips secretKey from an access-key credential on read", () => {
    const parsed = SanitizedExternalKmsAwsSchema.parse(awsAccessKeyInput);

    expect(parsed.credential.type).toBe(KmsAwsCredentialType.AccessKey);
    expect(parsed.credential.data).toHaveProperty("accessKey", "AKIAEXAMPLE");
    expect(parsed.credential.data).not.toHaveProperty("secretKey");
    // the secret value must not survive serialization anywhere in the response
    expect(JSON.stringify(parsed)).not.toContain("super-secret-value");
  });

  test("negative control: the pre-fix unsanitized schema would have returned secretKey", () => {
    const parsed = ExternalKmsAwsSchema.parse(awsAccessKeyInput);

    expect(parsed.credential.data).toHaveProperty("secretKey", "super-secret-value");
  });

  test("retains assume-role identifiers (that branch carries no secret material)", () => {
    const parsed = SanitizedExternalKmsAwsSchema.parse({
      credential: {
        type: KmsAwsCredentialType.AssumeRole,
        data: {
          assumeRoleArn: "arn:aws:iam::123456789012:role/infisical",
          externalId: "ext-1"
        }
      },
      awsRegion: "us-east-1"
    });

    expect(parsed.credential.data).toMatchObject({
      assumeRoleArn: "arn:aws:iam::123456789012:role/infisical",
      externalId: "ext-1"
    });
  });
});

const TENANT_ID = "11111111-2222-4333-8444-555555555555";
const CLIENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CLIENT_SECRET = "azure-client-secret-value";

const azureInput = (overrides: Record<string, unknown> = {}) => ({
  credential: {
    type: KmsAzureCredentialType.ClientSecret,
    data: { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }
  },
  vaultBaseUrl: "https://my-vault.vault.azure.net",
  keyName: "infisical-kms",
  ...overrides
});

const azureCredential = (data: Record<string, unknown>) => ({
  type: KmsAzureCredentialType.ClientSecret,
  data: { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, ...data }
});

const awsAccessKeyStored = {
  credential: {
    type: KmsAwsCredentialType.AccessKey,
    data: { accessKey: "AKIAEXAMPLE", secretKey: "aws-secret-key-value" }
  },
  awsRegion: "us-east-1",
  kmsKeyId: "key-123"
};

const awsAssumeRoleStored = {
  credential: {
    type: KmsAwsCredentialType.AssumeRole,
    data: { assumeRoleArn: "arn:aws:iam::123456789012:role/infisical", externalId: "ext-1" }
  },
  awsRegion: "us-east-1",
  kmsKeyId: "key-123"
};

const gcpStored = {
  credential: {
    type: KmsGcpCredentialType.ServiceAccount,
    project_id: "project",
    private_key_id: "gcp-private-key-id-value",
    private_key: "gcp-private-key-value",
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

const SECRETS = ["aws-secret-key-value", "gcp-private-key-value", "gcp-private-key-id-value", CLIENT_SECRET];

describe("SanitizedExternalKmsAzureSchema.parse", () => {
  test("should keep the tenant, client, vault and key name and drop the client secret", () => {
    // Action
    const parsed = SanitizedExternalKmsAzureSchema.parse(azureInput());

    // Assert
    expect(parsed).toEqual({
      credential: { type: KmsAzureCredentialType.ClientSecret, data: { tenantId: TENANT_ID, clientId: CLIENT_ID } },
      vaultBaseUrl: "https://my-vault.vault.azure.net",
      keyName: "infisical-kms"
    });
    expect(JSON.stringify(parsed)).not.toContain(CLIENT_SECRET);
  });
});

describe("SanitizedExternalKmsConfigurationSchema.parse", () => {
  test.each([
    [
      "an AWS access key",
      awsAccessKeyStored,
      {
        credential: { type: KmsAwsCredentialType.AccessKey, data: { accessKey: "AKIAEXAMPLE" } },
        awsRegion: "us-east-1",
        kmsKeyId: "key-123"
      }
    ],
    ["an AWS assumed role", awsAssumeRoleStored, awsAssumeRoleStored],
    ["GCP", gcpStored, { gcpRegion: gcpStored.gcpRegion, keyName: gcpStored.keyName }],
    [
      "Azure",
      azureInput(),
      {
        credential: { type: KmsAzureCredentialType.ClientSecret, data: { tenantId: TENANT_ID, clientId: CLIENT_ID } },
        vaultBaseUrl: "https://my-vault.vault.azure.net",
        keyName: "infisical-kms"
      }
    ]
  ])("should return the stored configuration of %s through its own member, without a secret", (_, stored, expected) => {
    // Action
    const parsed = SanitizedExternalKmsConfigurationSchema.parse(stored);

    // Assert
    expect(parsed).toEqual(expected);
    const serialized = JSON.stringify(parsed);
    SECRETS.forEach((secret) => expect(serialized).not.toContain(secret));
  });

  test("should refuse a configuration that belongs to no provider instead of passing it through", () => {
    // Action
    const result = SanitizedExternalKmsConfigurationSchema.safeParse({
      credential: { type: "unknown", data: { clientSecret: CLIENT_SECRET } },
      keyName: "infisical-kms"
    });

    // Assert
    expect(result.success).toBe(false);
  });
});

describe("ExternalKmsInputSchema.parse", () => {
  test("should accept an Azure provider and normalize its vault URL", () => {
    // Action
    const parsed = ExternalKmsInputSchema.parse({
      type: "azure",
      inputs: azureInput({ vaultBaseUrl: "https://My-Vault.vault.azure.net/" })
    });

    // Assert
    expect(parsed).toEqual({ type: KmsProviders.Azure, inputs: azureInput() });
  });

  test("should refuse an Azure provider that carries another provider's inputs", () => {
    // Action
    const result = ExternalKmsInputSchema.safeParse({ type: "azure", inputs: awsAccessKeyStored });

    // Assert
    expect(result.success).toBe(false);
  });
});

describe("ExternalKmsInputUpdateSchema.parse", () => {
  test.each([
    ["only the credential", { credential: azureCredential({ clientSecret: "rotated-secret" }) }],
    ["only the vault URL", { vaultBaseUrl: "https://other-vault.vault.azure.net" }],
    ["nothing", {}]
  ])("should accept an Azure update that sends %s", (_, inputs) => {
    // Action
    const parsed = ExternalKmsInputUpdateSchema.parse({ type: "azure", inputs });

    // Assert
    expect(parsed).toEqual({ type: KmsProviders.Azure, inputs });
  });

  test("should refuse an Azure update with a vault URL that is not a Key Vault", () => {
    // Action
    const result = ExternalKmsInputUpdateSchema.safeParse({
      type: "azure",
      inputs: { vaultBaseUrl: "https://my-vault.vault.azure.net.evil.com" }
    });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should refuse an Azure update whose credential leaves out the client secret", () => {
    // Action
    const result = ExternalKmsInputUpdateSchema.safeParse({
      type: "azure",
      inputs: {
        credential: { type: KmsAzureCredentialType.ClientSecret, data: { tenantId: TENANT_ID, clientId: CLIENT_ID } }
      }
    });

    // Assert
    expect(result.success).toBe(false);
  });
});

describe("ExternalKmsAzureSchema.parse", () => {
  test.each([
    "https://My-Vault.vault.azure.net/",
    "https://MY-VAULT.VAULT.AZURE.NET",
    "  https://my-vault.vault.azure.net  ",
    "https://my-vault.vault.azure.net"
  ])("should store the vault URL %j as the lowercase origin", (vaultBaseUrl) => {
    // Action
    const parsed = ExternalKmsAzureSchema.parse(azureInput({ vaultBaseUrl }));

    // Assert
    expect(parsed.vaultBaseUrl).toBe("https://my-vault.vault.azure.net");
  });

  test("should return the same object when its own output is parsed again", () => {
    // Setup
    const first = ExternalKmsAzureSchema.parse(azureInput({ vaultBaseUrl: "https://My-Vault.vault.azure.net/" }));

    // Action
    const second = ExternalKmsAzureSchema.parse(first);

    // Assert
    expect(second).toEqual(first);
  });

  test("should trim the tenant ID, client ID, client secret and key name, and accept uppercase UUIDs", () => {
    // Action
    const parsed = ExternalKmsAzureSchema.parse(
      azureInput({
        credential: azureCredential({
          tenantId: ` ${TENANT_ID.toUpperCase()} `,
          clientId: `\t${CLIENT_ID.toUpperCase()}\n`,
          clientSecret: ` ${CLIENT_SECRET} `
        }),
        keyName: " Infisical-KMS-2 "
      })
    );

    // Assert
    expect(parsed.credential.data).toEqual({
      tenantId: TENANT_ID.toUpperCase(),
      clientId: CLIENT_ID.toUpperCase(),
      clientSecret: CLIENT_SECRET
    });
    expect(parsed.keyName).toBe("Infisical-KMS-2");
  });

  test("should accept a client secret of 256 characters and a key name of 127", () => {
    // Action
    const result = ExternalKmsAzureSchema.safeParse(
      azureInput({ credential: azureCredential({ clientSecret: "s".repeat(256) }), keyName: "k".repeat(127) })
    );

    // Assert
    expect(result.success).toBe(true);
  });

  test.each([
    ["a tenant ID that is not a UUID", { credential: azureCredential({ tenantId: "contoso.onmicrosoft.com" }) }],
    ["a client ID that is not a UUID", { credential: azureCredential({ clientId: "my-app" }) }],
    ["an empty client secret", { credential: azureCredential({ clientSecret: "" }) }],
    ["a client secret of only spaces", { credential: azureCredential({ clientSecret: "   " }) }],
    ["a client secret over 256 characters", { credential: azureCredential({ clientSecret: "s".repeat(257) }) }],
    ["a credential of another type", { credential: { ...azureCredential({}), type: "certificate" } }],
    ["a key name with a slash", { keyName: "infisical/kms" }],
    ["a key name with a dot", { keyName: "infisical.kms" }],
    ["a key name with a space", { keyName: "infisical kms" }],
    ["a key name with an underscore", { keyName: "infisical_kms" }],
    ["an empty key name", { keyName: "" }],
    ["a key name over 127 characters", { keyName: "k".repeat(128) }],
    ["a key name with a version", { keyName: "infisical-kms/0123456789abcdef0123456789abcdef" }],
    ["an empty vault URL", { vaultBaseUrl: "" }],
    ["a vault URL over 255 characters", { vaultBaseUrl: `https://${"v".repeat(240)}.vault.azure.net` }]
  ])("should refuse %s", (_, overrides) => {
    // Action
    const result = ExternalKmsAzureSchema.safeParse(azureInput(overrides));

    // Assert
    expect(result.success).toBe(false);
  });

  test("should report the reason a vault URL was refused as the issue message", () => {
    // Action
    const result = ExternalKmsAzureSchema.safeParse(
      azureInput({ vaultBaseUrl: "https://my-vault.vault.usgovcloudapi.net" })
    );

    // Assert
    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject([
      {
        path: ["vaultBaseUrl"],
        message:
          "Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example https://my-vault.vault.azure.net."
      }
    ]);
  });

  // Tightening this schema bricks stored keys: the inputs are parsed again on every wrap and unwrap, so a
  // configuration the first release stored has to keep parsing to the same object.
  test("should keep reading the inputs the first release stored", () => {
    // Setup
    const stored =
      '{"credential":{"type":"client-secret","data":{"tenantId":"11111111-2222-4333-8444-555555555555","clientId":"AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE","clientSecret":"abc~DEF_123.ghi-JKL"}},"vaultBaseUrl":"https://my-vault.vault.azure.net","keyName":"Infisical-KMS-1"}';

    // Action
    const parsed = ExternalKmsAzureSchema.parse(JSON.parse(stored));

    // Assert
    expect(parsed).toEqual({
      credential: {
        type: "client-secret",
        data: {
          tenantId: "11111111-2222-4333-8444-555555555555",
          clientId: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
          clientSecret: "abc~DEF_123.ghi-JKL"
        }
      },
      vaultBaseUrl: "https://my-vault.vault.azure.net",
      keyName: "Infisical-KMS-1"
    });
    expect(JSON.stringify(parsed)).toBe(stored);
  });
});

describe("getAzureVaultBaseUrlProblem", () => {
  const LOOK_LIKE = "Vault base URL must look like https://my-vault.vault.azure.net.";
  const SOVEREIGN =
    "Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example https://my-vault.vault.azure.net.";
  const MANAGED_HSM =
    "Managed HSM isn't supported. Use an Azure Key Vault URL, for example https://my-vault.vault.azure.net. Premium vaults hold HSM-backed keys.";
  const ONLY_THE_VAULT =
    "Enter only the vault URL, for example https://my-vault.vault.azure.net, and put the key name in the key name field.";

  test.each([
    "https://my-vault.vault.azure.net",
    "https://my-vault.vault.azure.net/",
    "https://My-Vault.VAULT.AZURE.NET",
    "https://a1.vault.azure.net"
  ])("should find nothing wrong with %s", (url) => {
    expect(getAzureVaultBaseUrlProblem(url)).toBeNull();
  });

  test.each([
    ["an Azure Government vault", "https://my-vault.vault.usgovcloudapi.net", SOVEREIGN],
    ["an Azure China vault", "https://my-vault.vault.azure.cn", SOVEREIGN],
    ["an Azure Germany vault", "https://my-vault.vault.microsoftazure.de", SOVEREIGN],
    ["an Azure Government key identifier", "https://my-vault.vault.usgovcloudapi.net/keys/infisical-kms", SOVEREIGN],
    ["a Managed HSM", "https://my-hsm.managedhsm.azure.net", MANAGED_HSM],
    ["an Azure Government Managed HSM", "https://my-hsm.managedhsm.usgovcloudapi.net", MANAGED_HSM],
    ["a pasted key identifier", "https://my-vault.vault.azure.net/keys/infisical-kms", ONLY_THE_VAULT],
    [
      "a pasted key identifier with a version",
      "https://my-vault.vault.azure.net/keys/infisical-kms/0123456789abcdef0123456789abcdef",
      ONLY_THE_VAULT
    ],
    [
      "a pasted key identifier with a query string",
      "https://my-vault.vault.azure.net/keys/infisical-kms?api-version=7.4",
      ONLY_THE_VAULT
    ],
    ["a query string", "https://my-vault.vault.azure.net/?api-version=7.4", LOOK_LIKE],
    ["a query string and no slash", "https://my-vault.vault.azure.net?api-version=7.4", LOOK_LIKE],
    ["a fragment", "https://my-vault.vault.azure.net/#keys", LOOK_LIKE],
    ["a port", "https://my-vault.vault.azure.net:8443", LOOK_LIKE],
    ["a user and password", "https://user:pass@my-vault.vault.azure.net", LOOK_LIKE],
    ["plain http", "http://my-vault.vault.azure.net", LOOK_LIKE],
    ["a key identifier over plain http", "http://my-vault.vault.azure.net/keys/infisical-kms", LOOK_LIKE],
    ["a host that only starts like a vault", "https://x.vault.azure.net.evil.com", LOOK_LIKE],
    ["a vault host as the user of another host", "https://my-vault.vault.azure.net@evil.com", LOOK_LIKE],
    ["a nested label", "https://a.b.vault.azure.net", LOOK_LIKE],
    ["a private link host", "https://my-vault.privatelink.vaultcore.azure.net", LOOK_LIKE],
    ["no vault name", "https://vault.azure.net", LOOK_LIKE],
    ["a bare host name", "my-vault.vault.azure.net", LOOK_LIKE],
    ["a vault name alone", "my-vault", LOOK_LIKE],
    ["text that is not a URL", "not a url", LOOK_LIKE],
    ["an empty value", "", LOOK_LIKE]
  ])("should say what is wrong with %s", (_, url, problem) => {
    expect(getAzureVaultBaseUrlProblem(url)).toBe(problem);
  });

  test("should agree with the schema on every URL it accepts and refuses", () => {
    // Setup
    const urls = [
      "https://my-vault.vault.azure.net",
      "https://my-vault.vault.azure.net/",
      "https://my-vault.vault.azure.net/keys/k",
      "https://my-vault.vault.azure.cn",
      "https://my-hsm.managedhsm.azure.net",
      "http://my-vault.vault.azure.net",
      "not a url"
    ];

    // Action
    const accepted = urls.map((vaultBaseUrl) => ExternalKmsAzureSchema.safeParse(azureInput({ vaultBaseUrl })).success);

    // Assert
    expect(accepted).toEqual(urls.map((url) => getAzureVaultBaseUrlProblem(url) === null));
  });
});
