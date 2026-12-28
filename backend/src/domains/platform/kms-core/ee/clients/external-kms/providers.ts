import { request } from "@app/lib/config/request";
import { safeRequest } from "@app/lib/validator";

import { TExternalKmsProviders } from "../../services/dependencies";
import { AwsKmsProviderFactory } from "./aws-kms-client";
import { AzureAccessTokenCache } from "./azure-access-token-cache";
import { AzureKmsClient, TAzureVaultTransport } from "./azure-kms-client";
import { GcpKmsProviderFactory } from "./gcp-kms-client";

const buildProviders = (vault: TAzureVaultTransport): TExternalKmsProviders => {
  const tokenCache = new AzureAccessTokenCache();
  return {
    aws: AwsKmsProviderFactory,
    gcp: GcpKmsProviderFactory,
    azure: ({ inputs, kmsId }) => AzureKmsClient.create({ inputs, kmsId, tokenCache, vault })
  };
};

// Build once per process and hand the same set to both KMS Core modules: the Azure token cache lives in it, and a
// saved credential and its use must share that cache.
export const defaultExternalKmsProviders = ({
  allowPrivateVaultAddresses
}: {
  // EXTERNAL_KMS_ALLOW_INTERNAL_IP: a self-hosted instance reaching a vault through its private endpoint.
  allowPrivateVaultAddresses: boolean;
}): TExternalKmsProviders =>
  buildProviders({
    get: (url, config) => safeRequest.get<unknown>(url, { ...config, allowPrivateIps: allowPrivateVaultAddresses }),
    post: (url, body, config) =>
      safeRequest.post<unknown>(url, body, { ...config, allowPrivateIps: allowPrivateVaultAddresses })
  });

// For migrations and scripts. A declared exception to "a URL a user configured goes through safeRequest": that
// helper reads the app's environment config, which a migration run from the knex CLI never loads, and a data
// migration that could not open Azure-keyed projects would skip them and still be recorded as applied. The plain
// client is safe here because the Azure client only ever calls https://<name>.vault.azure.net, a Microsoft-owned
// zone, over TLS and without following redirects. It also reaches a vault's private endpoint whatever the flags say.
// The plain client still logs each response, so the logger must be initialised, as the knexfile does.
export const standaloneExternalKmsProviders = (): TExternalKmsProviders =>
  buildProviders({
    get: (url, config) => request.get<unknown>(url, config),
    post: (url, body, config) => request.post<unknown>(url, body, config)
  });
