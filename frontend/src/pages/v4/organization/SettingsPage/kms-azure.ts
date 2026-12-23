import type { ZodError } from "zod";

import {
  AddExternalKmsSchema,
  ExternalKmsAzureSchema,
  ExternalKmsProvider,
  type Kms,
  KmsAzureCredentialType
} from "@app/hooks/api/kms/types";

import type { KmsFormMode } from "./kms-forms";

export type AzureDraft = {
  name: string;
  description: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  vaultBaseUrl: string;
  keyName: string;
};

const DetailsSchema = AddExternalKmsSchema.pick({ name: true, description: true });
const CredentialSchema = ExternalKmsAzureSchema.pick({ credential: true });

// The client secret always starts blank: a read never returns it, and the demo store keeps what was typed.
export const azureDraftOf = (kms?: Kms): AzureDraft => {
  const configuration = kms?.externalKms.configuration ?? {};
  const data = configuration.credential?.data ?? {};
  return {
    name: kms?.name ?? "",
    description: kms?.description ?? "",
    tenantId: data.tenantId ?? "",
    clientId: data.clientId ?? "",
    clientSecret: "",
    vaultBaseUrl: configuration.vaultBaseUrl ?? "",
    keyName: configuration.keyName ?? ""
  };
};

export const azureCredentialInputsOf = (draft: AzureDraft) => ({
  credential: {
    type: KmsAzureCredentialType.ClientSecret as const,
    data: {
      tenantId: draft.tenantId.trim(),
      clientId: draft.clientId.trim(),
      clientSecret: draft.clientSecret.trim()
    }
  }
});

export const azureInputsOf = (draft: AzureDraft) => ({
  ...azureCredentialInputsOf(draft),
  vaultBaseUrl: draft.vaultBaseUrl.trim(),
  keyName: draft.keyName.trim()
});

// Credentials mode checks only what it sends: the vault and the key are locked there and stay out of the request.
export const azureDraftErrorOf = (mode: KmsFormMode, draft: AzureDraft): ZodError | undefined => {
  if (mode === "create")
    return AddExternalKmsSchema.safeParse({
      name: draft.name,
      description: draft.description,
      configuration: { type: ExternalKmsProvider.Azure, inputs: azureInputsOf(draft) }
    }).error;
  if (mode === "details")
    return DetailsSchema.safeParse({ name: draft.name, description: draft.description }).error;
  return CredentialSchema.safeParse(azureCredentialInputsOf(draft)).error;
};
