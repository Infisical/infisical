import { TExternalKmsAwsSchema, TExternalKmsProviderFns } from "@app/ee/services/external-kms/providers/model";

export type TAwsKmsProvider = TExternalKmsProviderFns & {
  generateInputKmsKey: () => Promise<TExternalKmsAwsSchema>;
};

export type TGcpKmsProvider = TExternalKmsProviderFns & {
  getKeysList: () => Promise<{ keys: string[] }>;
};

export type TAzureKmsProvider = TExternalKmsProviderFns & {
  // Proves a changed configuration still opens the data keys projects already hold, one per key version among them.
  validateUnwrap: (encryptedBlobs: Buffer[]) => Promise<void>;
};

// Replaceable so tests can use a fake provider. The client validates `inputs`.
export type TExternalKmsProviders = {
  aws: (args: { inputs: unknown }) => Promise<TAwsKmsProvider>;
  gcp: (args: { inputs: unknown }) => Promise<TGcpKmsProvider>;
  // kmsId names the Infisical key in what a project reader is told when Azure refuses. Unset while creating one.
  azure: (args: { inputs: unknown; kmsId?: string }) => Promise<TAzureKmsProvider>;
};
