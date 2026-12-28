import { DomainError, RuleViolationError } from "@app/domains/lib/errors";
import {
  ExternalKmsAwsSchema,
  ExternalKmsAzureSchema,
  ExternalKmsGcpSchema,
  KmsProviders,
  TExternalKmsAwsSchema,
  TExternalKmsAzureSchema,
  TExternalKmsGcpSchema
} from "@app/ee/services/external-kms/providers/model";

import { TCipherPair } from "../../../ce/models/data-key";
import { TExternalKeyRef } from "../../../ce/models/external-key-config";

export type TProviderInput = TExternalKmsAwsSchema | TExternalKmsGcpSchema | TExternalKmsAzureSchema;

export type TOpenedInputs =
  | { type: KmsProviders.Aws; inputs: TExternalKmsAwsSchema }
  | { type: KmsProviders.Gcp; inputs: TExternalKmsGcpSchema }
  | { type: KmsProviders.Azure; inputs: TExternalKmsAzureSchema };

// Inputs are encrypted with the data key of the key's org.
export const openProviderInputs = (ref: TExternalKeyRef, orgCipher: TCipherPair): TOpenedInputs => {
  const raw = JSON.parse(
    orgCipher.decryptor({ cipherTextBlob: ref.encryptedProviderInputs }).toString("utf8")
  ) as unknown;
  switch (ref.provider) {
    case KmsProviders.Aws:
      return { type: KmsProviders.Aws, inputs: ExternalKmsAwsSchema.parse(raw) };
    case KmsProviders.Gcp:
      return { type: KmsProviders.Gcp, inputs: ExternalKmsGcpSchema.parse(raw) };
    case KmsProviders.Azure:
      return { type: KmsProviders.Azure, inputs: ExternalKmsAzureSchema.parse(raw) };
    default:
      throw new RuleViolationError({ message: "Invalid KMS provider." });
  }
};

// A client that already worded its failure as a domain error keeps its kind and message.
export const providerError = (provider: string, error: unknown, fallback: string) => {
  if (error instanceof DomainError) return error;
  return new RuleViolationError({ message: error instanceof Error ? `${provider} error: ${error.message}` : fallback });
};
