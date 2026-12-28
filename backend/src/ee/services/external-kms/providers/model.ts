import RE2 from "re2";
import { z } from "zod";

import { isValidAzureKeyVaultUrl } from "@app/lib/validator";

export enum KmsProviders {
  Aws = "aws",
  Gcp = "gcp",
  Azure = "azure"
}

export enum KmsAwsCredentialType {
  AssumeRole = "assume-role",
  AccessKey = "access-key"
}
// Google uses snake_case for their enum values and we need to match that
export enum KmsGcpCredentialType {
  ServiceAccount = "service_account"
}

export enum KmsGcpKeyFetchAuthType {
  Credential = "credential",
  Kms = "kmsId"
}

export enum KmsAzureCredentialType {
  ClientSecret = "client-secret"
}

const AwsConnectionAssumeRoleCredentialsSchema = z.object({
  assumeRoleArn: z.string().trim().min(1).describe("AWS user role to be assumed by infisical"),
  externalId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "External ID sent when assuming the role. Must be your organization ID, which is also the default. An external KMS saved with another value keeps it until its credential changes, unless the value is another organization's ID or one of its project IDs."
    )
});

const AwsConnectionAccessTokenCredentialsSchema = z.object({
  accessKey: z.string().trim().min(1).describe("AWS user account access key"),
  secretKey: z.string().trim().min(1).describe("AWS user account secret key")
});

export const ExternalKmsAwsSchema = z.object({
  credential: z
    .discriminatedUnion("type", [
      z.object({
        type: z.literal(KmsAwsCredentialType.AccessKey),
        data: AwsConnectionAccessTokenCredentialsSchema
      }),
      z.object({
        type: z.literal(KmsAwsCredentialType.AssumeRole),
        data: AwsConnectionAssumeRoleCredentialsSchema
      })
    ])
    .describe("AWS credential information to connect"),
  awsRegion: z.string().min(1).trim().describe("AWS region to connect"),
  kmsKeyId: z
    .string()
    .trim()
    .optional()
    .describe("A pre existing AWS KMS key id to be used for encryption. If not provided a kms key will be generated.")
});
export type TExternalKmsAwsSchema = z.infer<typeof ExternalKmsAwsSchema>;

export const SanitizedExternalKmsAwsSchema = ExternalKmsAwsSchema.extend({
  credential: z.discriminatedUnion("type", [
    z.object({
      type: z.literal(KmsAwsCredentialType.AccessKey),
      data: AwsConnectionAccessTokenCredentialsSchema.pick({ accessKey: true })
    }),
    z.object({
      type: z.literal(KmsAwsCredentialType.AssumeRole),
      data: AwsConnectionAssumeRoleCredentialsSchema.pick({
        assumeRoleArn: true,
        externalId: true
      })
    })
  ])
});

export const ExternalKmsGcpCredentialSchema = z.object({
  type: z.literal(KmsGcpCredentialType.ServiceAccount),
  project_id: z.string().min(1),
  private_key_id: z.string().min(1),
  private_key: z.string().min(1),
  client_email: z.string().min(1),
  client_id: z.string().min(1),
  auth_uri: z.string().min(1),
  token_uri: z.string().min(1),
  auth_provider_x509_cert_url: z.string().min(1),
  client_x509_cert_url: z.string().min(1),
  // Pinned rather than passed through to the client: the value becomes part of the service hostname, and
  // the client resolves its own universe from the default anyway, so anything else here only ever produced
  // a mismatch error from google-gax.
  universe_domain: z.literal("googleapis.com", {
    errorMap: () => ({ message: "universe_domain must be 'googleapis.com'" })
  })
});

export type TExternalKmsGcpCredentialSchema = z.infer<typeof ExternalKmsGcpCredentialSchema>;

export const ExternalKmsGcpSchema = z.object({
  credential: ExternalKmsGcpCredentialSchema.describe("GCP Service Account JSON credential to connect"),
  gcpRegion: z.string().trim().describe("GCP region where the KMS key is located"),
  keyName: z.string().trim().describe("GCP key name")
});
export type TExternalKmsGcpSchema = z.infer<typeof ExternalKmsGcpSchema>;

export const SanitizedExternalKmsGcpSchema = ExternalKmsGcpSchema.pick({ gcpRegion: true, keyName: true });

export const ExternalKmsGcpClientSchema = ExternalKmsGcpSchema.pick({ gcpRegion: true }).extend({
  credential: ExternalKmsGcpCredentialSchema
});
export type TExternalKmsGcpClientSchema = z.infer<typeof ExternalKmsGcpClientSchema>;

const AZURE_VAULT_BASE_URL_EXAMPLE = "https://my-vault.vault.azure.net";
const AZURE_MANAGED_HSM_HOST = new RE2("\\.managedhsm\\.");
const AZURE_SOVEREIGN_VAULT_HOST = new RE2("\\.vault\\.(usgovcloudapi\\.net|azure\\.cn|microsoftazure\\.de)$");
const AZURE_KEY_NAME = new RE2("^[0-9a-zA-Z-]+$");

// What is wrong with a vault base URL, in the terms of the mistake made. The accept decision is isValidAzureKeyVaultUrl.
export const getAzureVaultBaseUrlProblem = (value: string): string | null => {
  if (isValidAzureKeyVaultUrl(value)) return null;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return `Vault base URL must look like ${AZURE_VAULT_BASE_URL_EXAMPLE}.`;
  }

  const host = parsed.hostname.toLowerCase();
  if (AZURE_MANAGED_HSM_HOST.test(host)) {
    return `Managed HSM isn't supported. Use an Azure Key Vault URL, for example ${AZURE_VAULT_BASE_URL_EXAMPLE}. Premium vaults hold HSM-backed keys.`;
  }
  if (AZURE_SOVEREIGN_VAULT_HOST.test(host)) {
    return `Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example ${AZURE_VAULT_BASE_URL_EXAMPLE}.`;
  }
  const hasPath = parsed.pathname !== "/" && parsed.pathname !== "";
  if (hasPath && parsed.protocol === "https:" && isValidAzureKeyVaultUrl(`https://${host}`)) {
    return `Enter only the vault URL, for example ${AZURE_VAULT_BASE_URL_EXAMPLE}, and put the key name in the key name field.`;
  }
  return `Vault base URL must look like ${AZURE_VAULT_BASE_URL_EXAMPLE}.`;
};

const AzureClientSecretCredentialSchema = z.object({
  tenantId: z
    .string()
    .trim()
    .uuid("Tenant ID must be a UUID")
    .describe("Directory (tenant) ID of the Microsoft Entra ID tenant that holds the app registration"),
  clientId: z
    .string()
    .trim()
    .uuid("Client ID must be a UUID")
    .describe("Application (client) ID of the app registration Infisical signs in as"),
  clientSecret: z
    .string()
    .trim()
    .min(1, "Client secret is required")
    .max(256)
    .describe("Value of a client secret of the app registration, not its secret ID")
});

// Also the stored format: these inputs are parsed again every time the key is used, so a rule added here must
// keep accepting what is already stored. Kept a plain object so .partial() works for updates.
export const ExternalKmsAzureSchema = z.object({
  credential: z
    .object({
      type: z.literal(KmsAzureCredentialType.ClientSecret),
      data: AzureClientSecretCredentialSchema
    })
    .describe(
      "Credential Infisical signs in to Microsoft Entra ID with. To change any part of it, send the whole credential, client secret included."
    ),
  vaultBaseUrl: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .superRefine((value, ctx) => {
      const problem = getAzureVaultBaseUrlProblem(value);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    })
    .transform((value) => new URL(value).origin)
    .describe(
      `URL of the Azure Key Vault that holds the key, for example ${AZURE_VAULT_BASE_URL_EXAMPLE}. Changing it requires sending the credential in the same request.`
    ),
  keyName: z
    .string()
    .trim()
    .min(1, "Key name is required")
    .max(127)
    .regex(AZURE_KEY_NAME, "Key name can only contain letters, digits and hyphens")
    .describe(
      "Name of an RSA key in the vault, used to wrap and unwrap project keys. Cannot be changed after creation."
    )
});
export type TExternalKmsAzureSchema = z.infer<typeof ExternalKmsAzureSchema>;

export const SanitizedExternalKmsAzureSchema = z.object({
  credential: z.object({
    type: z.literal(KmsAzureCredentialType.ClientSecret),
    data: z.object({ tenantId: z.string(), clientId: z.string() })
  }),
  vaultBaseUrl: z.string(),
  keyName: z.string()
});

// What a read returns as an external KMS's configuration. A union takes the first member that parses and strips the
// rest, so this is what keeps credentials out of responses. Each member needs a required field the others lack.
export const SanitizedExternalKmsConfigurationSchema = z.union([
  SanitizedExternalKmsAwsSchema,
  SanitizedExternalKmsGcpSchema,
  SanitizedExternalKmsAzureSchema
]);

// The root schema of the JSON
export const ExternalKmsInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal(KmsProviders.Aws), inputs: ExternalKmsAwsSchema }),
  z.object({ type: z.literal(KmsProviders.Gcp), inputs: ExternalKmsGcpSchema }),
  z.object({ type: z.literal(KmsProviders.Azure), inputs: ExternalKmsAzureSchema })
]);
export type TExternalKmsInputSchema = z.infer<typeof ExternalKmsInputSchema>;

export const ExternalKmsInputUpdateSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal(KmsProviders.Aws), inputs: ExternalKmsAwsSchema.partial() }),
  z.object({ type: z.literal(KmsProviders.Gcp), inputs: ExternalKmsGcpSchema.partial() }),
  z.object({ type: z.literal(KmsProviders.Azure), inputs: ExternalKmsAzureSchema.partial() })
]);
export type TExternalKmsInputUpdateSchema = z.infer<typeof ExternalKmsInputUpdateSchema>;

// generic function shared by all provider
export type TExternalKmsProviderFns = {
  validateConnection: () => Promise<boolean>;
  encrypt: (data: Buffer) => Promise<{ encryptedBlob: Buffer<ArrayBuffer> }>;
  decrypt: (encryptedBlob: Buffer) => Promise<{ data: Buffer<ArrayBuffer> }>;
  cleanup: () => Promise<void>;
};
