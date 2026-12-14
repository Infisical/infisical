import { BlobServiceClient, RestError, StorageSharedKeyCredential } from "@azure/storage-blob";
import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { AzureBlobStorageConnectionMethod } from "../../models/providers/azure-blob-storage/azure-blob-storage-connection-enums";
import { TAzureBlobStorageConnectionConfig } from "../../models/providers/azure-blob-storage/azure-blob-storage-connection-types";

type TAzureAccessToken = { token: string; expiresOnTimestamp: number };

const AZURE_STORAGE_SCOPE = "https://storage.azure.com/.default";
const DELEGATION_KEY_PROBE_MS = 5 * 60 * 1000;
const CLIENT_CACHE_MAX_ENTRIES = 200;
const AZURE_CALL_TIMEOUT_MS = 15_000;
export const AZURE_RETRY_OPTIONS = { maxTries: 2 };

// The SDK's tryTimeoutInMs only sets Azure's server-side timeout, so an unresponsive host needs a client-side abort
export const azureCallOptions = () => ({ abortSignal: AbortSignal.timeout(AZURE_CALL_TIMEOUT_MS) });

type TAzureBlobStorageCredentials = TAzureBlobStorageConnectionConfig["credentials"];

export const getAzureBlobStorageConnectionListItem = () => {
  return {
    name: "Azure Blob Storage" as const,
    app: AppConnectionProvider.AzureBlobStorage as const,
    methods: Object.values(AzureBlobStorageConnectionMethod) as [
      AzureBlobStorageConnectionMethod.ClientSecret,
      AzureBlobStorageConnectionMethod.AccessKey
    ]
  };
};

const getAzureBlobStorageAccountUrl = (accountName: string) => {
  const developmentEndpointUrl = getConfig().azureBlobStorageDevelopmentEndpointUrl;
  return developmentEndpointUrl
    ? `${developmentEndpointUrl}/${accountName}`
    : `https://${accountName}.blob.core.windows.net`;
};

const createClientSecretTokenCredential = ({
  tenantId,
  clientId,
  clientSecret
}: {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}) => {
  let cached: TAzureAccessToken | null = null;
  return {
    getToken: async (): Promise<TAzureAccessToken> => {
      if (cached && cached.expiresOnTimestamp > Date.now() + 60_000) return cached;
      const { data } = await request.post<{ access_token: string; expires_in: number }>(
        IntegrationUrls.AZURE_TOKEN_URL.replace("common", tenantId),
        new URLSearchParams({
          grant_type: "client_credentials",
          scope: AZURE_STORAGE_SCOPE,
          client_id: clientId,
          client_secret: clientSecret
        }),
        { timeout: AZURE_CALL_TIMEOUT_MS }
      );
      cached = { token: data.access_token, expiresOnTimestamp: Date.now() + data.expires_in * 1000 };
      return cached;
    }
  };
};

type TAzureBlobStorageServiceClient = {
  accountName: string;
  serviceClient: BlobServiceClient;
  sharedKeyCredential: StorageSharedKeyCredential | null;
  cacheKey: string;
};

// Clients are reused across requests so the Entra token cached inside them survives between chunk uploads
const clientCache = new Map<string, TAzureBlobStorageServiceClient>();

export const getAzureBlobStorageServiceClient = (
  method: AzureBlobStorageConnectionMethod,
  credentials: unknown
): TAzureBlobStorageServiceClient => {
  const creds = credentials as TAzureBlobStorageCredentials;
  const cacheKey = crypto.nativeCrypto
    .createHash("sha256")
    .update(JSON.stringify([method, creds]))
    .digest("hex");
  const cached = clientCache.get(cacheKey);
  if (cached) return cached;

  const url = getAzureBlobStorageAccountUrl(creds.accountName);
  let client: TAzureBlobStorageServiceClient;
  if (method === AzureBlobStorageConnectionMethod.AccessKey) {
    const { accountName, accountKey } = creds as { accountName: string; accountKey: string };
    const sharedKeyCredential = new StorageSharedKeyCredential(accountName, accountKey);
    client = {
      accountName,
      serviceClient: new BlobServiceClient(url, sharedKeyCredential, { retryOptions: AZURE_RETRY_OPTIONS }),
      sharedKeyCredential,
      cacheKey
    };
  } else {
    const { accountName, tenantId, clientId, clientSecret } = creds as {
      accountName: string;
      tenantId: string;
      clientId: string;
      clientSecret: string;
    };
    client = {
      accountName,
      serviceClient: new BlobServiceClient(
        url,
        createClientSecretTokenCredential({ tenantId, clientId, clientSecret }),
        {
          retryOptions: AZURE_RETRY_OPTIONS
        }
      ),
      sharedKeyCredential: null,
      cacheKey
    };
  }

  if (clientCache.size >= CLIENT_CACHE_MAX_ENTRIES) {
    const oldest = clientCache.keys().next().value;
    if (oldest) clientCache.delete(oldest);
  }
  clientCache.set(cacheKey, client);
  return client;
};

export const isAzureNetworkError = (error: unknown) =>
  (error instanceof RestError && !error.statusCode) ||
  (error instanceof AxiosError && !error.response) ||
  (error instanceof Error && error.name === "AbortError");

export const AZURE_KEY_AUTH_DISABLED_CODE = "KeyBasedAuthenticationNotPermitted";

export const describeAzureStorageError = (error: unknown) => {
  if (isAzureNetworkError(error)) return "the service could not be reached";
  if (error instanceof RestError) {
    return error.code ? `${error.code} (HTTP ${error.statusCode})` : `HTTP ${error.statusCode}`;
  }
  if (error instanceof AxiosError) {
    const data = error.response?.data as { error_description?: string } | undefined;
    return data?.error_description?.split("\r\n")[0] ?? error.message;
  }
  return (error as Error)?.message ?? "unknown error";
};

export const validateAzureBlobStorageConnectionCredentials = async (config: TAzureBlobStorageConnectionConfig) => {
  const { serviceClient, accountName } = getAzureBlobStorageServiceClient(config.method, config.credentials);

  try {
    if (config.method === AzureBlobStorageConnectionMethod.ClientSecret) {
      const now = new Date();
      await serviceClient.getUserDelegationKey(
        now,
        new Date(now.getTime() + DELEGATION_KEY_PROBE_MS),
        azureCallOptions()
      );
    } else {
      await serviceClient.getProperties(azureCallOptions());
    }
  } catch (error) {
    // The SDK error carries the outgoing request, auth header included, so only its summary is logged
    logger.warn(
      `Azure Blob Storage credential check failed [orgId=${config.orgId}] [accountName=${accountName}] [error=${describeAzureStorageError(error)}]`
    );

    if (error instanceof AxiosError) {
      throw new RuleViolationError({
        message: error.response
          ? `Microsoft Entra ID rejected the client credentials: ${describeAzureStorageError(error)}`
          : "Could not reach Microsoft Entra ID to sign in with the client credentials. Try again later."
      });
    }

    if (error instanceof RestError && error.code === AZURE_KEY_AUTH_DISABLED_CODE) {
      throw new RuleViolationError({
        message: `Storage account '${accountName}' doesn't allow access keys. Allow storage account key access on the account, or use the Client Secret method.`
      });
    }

    if (error instanceof RestError && error.statusCode === 403) {
      throw new RuleViolationError({
        message:
          config.method === AzureBlobStorageConnectionMethod.ClientSecret
            ? `The app registration can't get a signing key from storage account '${accountName}' (${describeAzureStorageError(error)}). Assign it the Storage Blob Delegator role on the account, and check that the account's firewall allows Infisical.`
            : `Storage account '${accountName}' rejected the account key (${describeAzureStorageError(error)}). Verify the key and that the account's firewall allows Infisical.`
      });
    }

    if (error instanceof RestError && error.statusCode) {
      throw new RuleViolationError({
        message: `Storage account '${accountName}' returned ${describeAzureStorageError(error)}`
      });
    }

    throw new RuleViolationError({
      message: `Could not reach storage account '${accountName}'. Verify the account name and try again.`
    });
  }

  return config.credentials;
};
