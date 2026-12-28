import slugify from "@sindresorhus/slugify";
import { z } from "zod";

import { slugSchema } from "@app/lib/schemas";

export type Kms = {
  id: string;
  description: string;
  orgId: string;
  name: string;
  externalKms: {
    id: string;
    status: string;
    statusDetails: string;
    provider: string;
    configuration: Record<string, any>;
    credentialsHash?: string;
    hasLegacyExternalId?: boolean;
  };
};

export type KmsListEntry = {
  id: string;
  description: string;
  isDisabled: boolean;
  createdAt: string;
  updatedAt: string;
  name: string;
  externalKms: {
    provider: string;
    status: string;
    statusDetails: string;
  };
};

export enum KmsType {
  Internal = "internal",
  External = "external"
}

export enum ExternalKmsProvider {
  Aws = "aws",
  Gcp = "gcp",
  Azure = "azure"
}

export const INTERNAL_KMS_KEY_ID = "internal";

export enum KmsAwsCredentialType {
  AssumeRole = "assume-role",
  AccessKey = "access-key"
}
// Google uses snake_case for their enum values and we need to match that
export enum KmsGcpCredentialType {
  ServiceAccount = "service_account"
}

export enum KmsAzureCredentialType {
  ClientSecret = "client-secret"
}

export const ExternalKmsAwsSchema = z.object({
  credential: z
    .discriminatedUnion("type", [
      z.object({
        type: z.literal(KmsAwsCredentialType.AccessKey),
        data: z.object({
          accessKey: z.string().trim().min(1).describe("AWS user account access key"),
          secretKey: z.string().trim().min(1).describe("AWS user account secret key")
        })
      }),
      z.object({
        type: z.literal(KmsAwsCredentialType.AssumeRole),
        data: z.object({
          assumeRoleArn: z
            .string()
            .trim()
            .min(1)
            .describe("AWS user role to be assumed by infisical"),
          externalId: z
            .string()
            .trim()
            .optional()
            .transform((value) => value || undefined)
            .describe("AWS assume role external id for furthur security in authentication")
        })
      })
    ])
    .describe("AWS credential information to connect"),
  awsRegion: z.string().min(1).trim().describe("AWS region to connect"),
  kmsKeyId: z
    .string()
    .trim()
    .optional()
    .describe(
      "A pre existing AWS KMS key id to be used for encryption. If not provided a kms key will be generated."
    )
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
  universe_domain: z.string().min(1)
});

export type ExternalKmsGcpCredentialSchemaType = z.infer<typeof ExternalKmsGcpCredentialSchema>;

export const ExternalKmsGcpSchema = z.object({
  credential: ExternalKmsGcpCredentialSchema.describe(
    "GCP Service Account JSON credential to connect"
  ),
  gcpRegion: z.string().min(1).trim().describe("GCP region where the KMS key is located"),
  keyName: z.string().min(1).trim().describe("GCP key name")
});
export type ExternalKmsGcpSchemaType = z.infer<typeof ExternalKmsGcpSchema>;

const AZURE_VAULT_BASE_URL_EXAMPLE = "https://my-vault.vault.azure.net";
const AZURE_VAULT_BASE_URL_SHAPE = `Vault base URL must look like ${AZURE_VAULT_BASE_URL_EXAMPLE}.`;
const AZURE_KEY_VAULT_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.vault\.azure\.net$/;
const AZURE_MANAGED_HSM_HOST = /\.managedhsm\./;
const AZURE_SOVEREIGN_VAULT_HOST = /\.vault\.(usgovcloudapi\.net|azure\.cn|microsoftazure\.de)$/;

// Same checks and wording as the backend's getAzureVaultBaseUrlProblem, so the message lands on the field
// instead of coming back from the server as a toast.
export const getAzureVaultBaseUrlProblem = (value: string): string | null => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return AZURE_VAULT_BASE_URL_SHAPE;
  }

  const host = parsed.hostname.toLowerCase();
  const isVaultHost = AZURE_KEY_VAULT_HOST.test(host);
  const isBareOrigin =
    !parsed.username &&
    !parsed.password &&
    !parsed.port &&
    !parsed.search &&
    !parsed.hash &&
    (parsed.pathname === "/" || parsed.pathname === "");
  if (parsed.protocol === "https:" && isVaultHost && isBareOrigin) return null;

  if (AZURE_MANAGED_HSM_HOST.test(host)) {
    return `Managed HSM isn't supported. Use an Azure Key Vault URL, for example ${AZURE_VAULT_BASE_URL_EXAMPLE}. Premium vaults hold HSM-backed keys.`;
  }
  if (AZURE_SOVEREIGN_VAULT_HOST.test(host)) {
    return `Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example ${AZURE_VAULT_BASE_URL_EXAMPLE}.`;
  }
  const hasPath = parsed.pathname !== "/" && parsed.pathname !== "";
  if (parsed.protocol === "https:" && isVaultHost && hasPath) {
    return `Enter only the vault URL, for example ${AZURE_VAULT_BASE_URL_EXAMPLE}, and put the key name in the key name field.`;
  }
  return AZURE_VAULT_BASE_URL_SHAPE;
};

// Each field reports at most one issue: the forms key errors by field and keep the last one.
export const ExternalKmsAzureSchema = z.object({
  credential: z
    .object({
      type: z.literal(KmsAzureCredentialType.ClientSecret),
      data: z.object({
        tenantId: z
          .string()
          .trim()
          .uuid("Tenant ID must be a UUID.")
          .describe("Directory (tenant) ID of the Microsoft Entra ID tenant"),
        clientId: z
          .string()
          .trim()
          .uuid("Client ID must be a UUID.")
          .describe("Application (client) ID of the app registration"),
        clientSecret: z
          .string()
          .trim()
          .min(1, "Client secret is required.")
          .max(256, "Client secret can't be longer than 256 characters.")
          .describe("Value of a client secret of the app registration")
      })
    })
    .describe("Credential Infisical signs in to Microsoft Entra ID with"),
  vaultBaseUrl: z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      let problem: string | null;
      if (!value) problem = "Vault base URL is required.";
      else if (value.length > 255) problem = "Vault base URL can't be longer than 255 characters.";
      else problem = getAzureVaultBaseUrlProblem(value);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    })
    .describe("URL of the Azure Key Vault that holds the key"),
  keyName: z
    .string()
    .trim()
    .min(1, "Key name is required.")
    .max(127, "Key name can't be longer than 127 characters.")
    .regex(/^[0-9a-zA-Z-]*$/, "Key name can only contain letters, digits and hyphens.")
    .describe("Name of an RSA key in the vault")
});
export type ExternalKmsAzureSchemaType = z.infer<typeof ExternalKmsAzureSchema>;

export const ExternalKmsInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal(ExternalKmsProvider.Aws), inputs: ExternalKmsAwsSchema }),
  z.object({ type: z.literal(ExternalKmsProvider.Gcp), inputs: ExternalKmsGcpSchema }),
  z.object({ type: z.literal(ExternalKmsProvider.Azure), inputs: ExternalKmsAzureSchema })
]);

export const AddExternalKmsSchema = z.object({
  name: slugSchema({ min: 1, field: "Alias" }),
  description: z.string().trim().optional(),
  configuration: ExternalKmsInputSchema
});

export type AddExternalKmsType = z.infer<typeof AddExternalKmsSchema>;

// we need separate schema for update because the credential field is not required on GCP
export const ExternalKmsUpdateInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal(ExternalKmsProvider.Aws), inputs: ExternalKmsAwsSchema.partial() }),
  z.object({
    type: z.literal(ExternalKmsProvider.Gcp),
    inputs: ExternalKmsGcpSchema.partial()
  }),
  z.object({
    type: z.literal(ExternalKmsProvider.Azure),
    inputs: ExternalKmsAzureSchema.partial()
  })
]);

export const UpdateExternalKmsSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .refine((v) => slugify(v) === v, {
      message: "Alias must be a valid slug"
    })
    .optional(),
  description: z.string().trim().optional(),
  configuration: ExternalKmsUpdateInputSchema.optional()
});

export type UpdateExternalKmsType = z.infer<typeof UpdateExternalKmsSchema>;

const GCP_CREDENTIAL_MAX_FILE_SIZE = 8 * 1024; // 8KB
const GCP_CREDENTIAL_ACCEPTED_FILE_TYPES = ["application/json"];

const GcpCredentialFileSchema =
  typeof window === "undefined"
    ? z.any()
    : z
        .instanceof(FileList)
        .refine((files) => files?.length === 1, "Credential file is required.")
        .refine(
          (files) => files?.[0]?.size <= GCP_CREDENTIAL_MAX_FILE_SIZE,
          "Max file size is 8KB."
        )
        .refine(
          (files) => GCP_CREDENTIAL_ACCEPTED_FILE_TYPES.includes(files?.[0]?.type),
          "Only .json files are accepted."
        );

const AddExternalKmsGcpFormSchemaStandardInputs = z.object({
  keyObject: z
    .object({ label: z.string().trim(), value: z.string().trim() })
    .describe("GCP key name"),
  gcpRegion: z.object({ label: z.string().trim(), value: z.string().trim() }).describe("GCP Region")
});

export const AddExternalKmsGcpFormSchema = z.discriminatedUnion("formType", [
  z
    .object({
      formType: z.literal("newGcpKms"),
      // `FileList` is a browser-only (window-specific) type, so we need to handle it differently on the server to avoid SSR errors
      credentialFile: GcpCredentialFileSchema
    })
    .merge(AddExternalKmsGcpFormSchemaStandardInputs)
    .merge(AddExternalKmsSchema.pick({ name: true, description: true })),
  z
    .object({
      formType: z.literal("updateGcpKms"),
      credentialFile: GcpCredentialFileSchema.optional()
    })
    .merge(AddExternalKmsGcpFormSchemaStandardInputs.partial())
    .merge(AddExternalKmsSchema.pick({ name: true, description: true }))
]);

export type AddExternalKmsGcpFormSchemaType = z.infer<typeof AddExternalKmsGcpFormSchema>;

export enum KmsGcpKeyFetchAuthType {
  Credential = "credential",
  Kms = "kmsId"
}
