import {
  AnonymousCredential,
  BlobSASPermissions,
  BlockBlobClient,
  generateBlobSASQueryParameters,
  RestError,
  SASProtocol,
  UserDelegationKey
} from "@azure/storage-blob";

import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { TAppConnection } from "@app/services/app-connection/app-connection-types";
import {
  AzureBlobStorageConnectionMethod,
  getAzureBlobStorageServiceClient
} from "@app/services/app-connection/azure-blob-storage";
import {
  AZURE_KEY_AUTH_DISABLED_CODE,
  AZURE_RETRY_OPTIONS,
  azureCallOptions,
  describeAzureStorageError,
  isAzureNetworkError
} from "@app/services/app-connection/azure-blob-storage/azure-blob-storage-connection-fns";

import { readUpTo } from "../aws-s3/aws-s3-provider-factory";
import {
  PAM_RECORDING_MAX_CHUNK_BYTES,
  PAM_RECORDING_PRESIGNED_URL_EXPIRY_SECONDS,
  PAM_RECORDING_SERVER_READ_TIMEOUT_MS
} from "../pam-recording-constants";
import {
  buildExternalChunkObjectKey,
  normalizeKeyPrefix,
  TPamRecordingAzureAccess,
  TPamRecordingResolvedConfig,
  TPamRecordingStorageProvider
} from "../pam-recording-storage-types";

const USER_DELEGATION_KEY_LIFETIME_MS = 60 * 60 * 1000;
const USER_DELEGATION_KEY_REFRESH_MS = 10 * 60 * 1000;
// SAS start times are checked against Azure's clock, so backdate them to tolerate skew
const SAS_CLOCK_SKEW_MS = 5 * 60 * 1000;

const DELEGATION_KEY_CACHE_MAX_ENTRIES = 200;
const DELETE_PAGE_SIZE = 500;
const DELETE_MAX_PAGES = 100;
const delegationKeyCache = new Map<string, { key: Promise<UserDelegationKey>; expiresAt: number }>();

export const resolveAzureBlobRecordingAccess = (
  appConnection: TAppConnection
): Pick<TPamRecordingResolvedConfig, "azure"> => {
  if (appConnection.app !== AppConnection.AzureBlobStorage) {
    throw new BadRequestError({ message: "Azure Blob Storage recordings need an Azure Blob Storage connection" });
  }

  const { accountName, serviceClient, sharedKeyCredential, cacheKey } = getAzureBlobStorageServiceClient(
    appConnection.method as AzureBlobStorageConnectionMethod,
    appConnection.credentials
  );

  const getUserDelegationKey = () => {
    const cached = delegationKeyCache.get(cacheKey);
    if (cached && cached.expiresAt - Date.now() > USER_DELEGATION_KEY_REFRESH_MS) return cached.key;

    const now = Date.now();
    const key = serviceClient
      .getUserDelegationKey(
        new Date(now - SAS_CLOCK_SKEW_MS),
        new Date(now + USER_DELEGATION_KEY_LIFETIME_MS),
        azureCallOptions()
      )
      .catch((err: unknown) => {
        delegationKeyCache.delete(cacheKey);
        throw err;
      });
    if (delegationKeyCache.size >= DELEGATION_KEY_CACHE_MAX_ENTRIES) {
      const oldest = delegationKeyCache.keys().next().value;
      if (oldest) delegationKeyCache.delete(oldest);
    }
    delegationKeyCache.set(cacheKey, { key, expiresAt: now + USER_DELEGATION_KEY_LIFETIME_MS });
    return key;
  };

  return { azure: { accountName, serviceClient, sharedKeyCredential, getUserDelegationKey } };
};

const getAzureAccess = (config: TPamRecordingResolvedConfig): TPamRecordingAzureAccess & { container: string } => {
  if (!config.azure || !config.bucket) {
    throw new BadRequestError({ message: "Azure Blob Storage backend requires a container and an Azure connection" });
  }
  return { ...config.azure, container: config.bucket };
};

enum AzureRecordingAction {
  CheckContainer = "checking the container",
  WriteTestBlob = "writing a test blob",
  SignLink = "signing a link to a recording",
  ReadChunk = "reading an uploaded chunk"
}

const toAzureBadRequest = (err: unknown, config: TPamRecordingResolvedConfig, action: AzureRecordingAction) => {
  const container = config.bucket;
  const accountName = config.azure?.accountName;
  if (isAzureNetworkError(err)) {
    return new BadRequestError({
      message: `Could not reach storage account '${accountName}' while ${action}. Check the account name and that its firewall allows Infisical.`
    });
  }
  if (err instanceof RestError && err.code === AZURE_KEY_AUTH_DISABLED_CODE) {
    return new BadRequestError({
      message: `Storage account '${accountName}' doesn't allow access keys. Allow storage account key access on the account, or use a Client Secret connection.`
    });
  }
  if (err instanceof RestError && err.statusCode === 403) {
    let hint = "Verify the account key and that the account's firewall allows Infisical.";
    if (!config.azure?.sharedKeyCredential) {
      hint =
        action === AzureRecordingAction.SignLink
          ? "Assign the connection's app registration the Storage Blob Delegator role on the storage account, and check that its firewall allows Infisical."
          : `Assign the connection's app registration the Storage Blob Data Contributor role on container '${container}', and check that the account's firewall allows Infisical.`;
    }
    return new BadRequestError({
      message: `Storage account '${accountName}' denied access to container '${container}' while ${action} (${describeAzureStorageError(err)}). ${hint}`
    });
  }
  return new BadRequestError({
    message: `Azure Blob Storage returned ${describeAzureStorageError(err)} for container '${container}' while ${action}`
  });
};

const mintBlobSasUrl = async (
  config: TPamRecordingResolvedConfig,
  objectKey: string,
  permissions: "c" | "r"
): Promise<string> => {
  const { accountName, serviceClient, sharedKeyCredential, getUserDelegationKey, container } = getAzureAccess(config);
  const now = Date.now();
  const values = {
    containerName: container,
    blobName: objectKey,
    permissions: BlobSASPermissions.parse(permissions),
    // Only a development endpoint (Azurite) is plain HTTP
    protocol: serviceClient.url?.startsWith("http:") ? SASProtocol.HttpsAndHttp : SASProtocol.Https,
    startsOn: new Date(now - SAS_CLOCK_SKEW_MS),
    expiresOn: new Date(now + PAM_RECORDING_PRESIGNED_URL_EXPIRY_SECONDS * 1000)
  };

  let sas;
  try {
    sas = sharedKeyCredential
      ? generateBlobSASQueryParameters(values, sharedKeyCredential)
      : generateBlobSASQueryParameters(values, await getUserDelegationKey(), accountName);
  } catch (err) {
    logger.warn(`Azure SAS signing failed [container=${container}] [error=${describeAzureStorageError(err)}]`);
    throw toAzureBadRequest(err, config, AzureRecordingAction.SignLink);
  }

  const blobUrl = serviceClient.getContainerClient(container).getBlobClient(objectKey).url;
  return `${blobUrl}?${sas.toString()}`;
};

export const AzureBlobRecordingStorageProvider: TPamRecordingStorageProvider = () => ({
  validateConfig: async ({ config }) => {
    const { serviceClient, container } = getAzureAccess(config);
    const containerClient = serviceClient.getContainerClient(container);

    let exists: boolean;
    try {
      exists = await containerClient.exists(azureCallOptions());
    } catch (err) {
      logger.warn(`Azure container check failed [container=${container}] [error=${describeAzureStorageError(err)}]`);
      throw toAzureBadRequest(err, config, AzureRecordingAction.CheckContainer);
    }
    if (!exists) {
      throw new BadRequestError({
        message: `Container '${container}' does not exist in storage account '${config.azure?.accountName}'`
      });
    }

    // Written through a SAS link like the gateway's uploads, so a key prefix Azure can't sign for fails here
    const testKey = `${normalizeKeyPrefix(config.keyPrefix)}.test/${crypto.nativeCrypto.randomUUID()}`;
    const body = Buffer.from("infisical-pam-recording-config-test");
    try {
      await new BlockBlobClient(await mintBlobSasUrl(config, testKey, "c"), new AnonymousCredential(), {
        retryOptions: AZURE_RETRY_OPTIONS
      }).upload(body, body.length, azureCallOptions());
    } catch (err) {
      logger.warn(`Azure test blob upload failed [container=${container}] [error=${describeAzureStorageError(err)}]`);
      if (err instanceof BadRequestError) throw err;
      throw toAzureBadRequest(err, config, AzureRecordingAction.WriteTestBlob);
    }

    try {
      await containerClient.getBlobClient(testKey).delete(azureCallOptions());
    } catch (err) {
      logger.warn(`Azure test blob cleanup failed [testKey=${testKey}] [error=${describeAzureStorageError(err)}]`);
    }
  },

  mintPresignedPut: async ({ config, projectId, sessionId, chunkIndex, ciphertextBytes, isKeyframe }) => {
    if (ciphertextBytes <= 0 || ciphertextBytes > PAM_RECORDING_MAX_CHUNK_BYTES) {
      throw new BadRequestError({
        message: `Chunk size out of range [bytes=${ciphertextBytes}, max=${PAM_RECORDING_MAX_CHUNK_BYTES}]`
      });
    }

    const objectKey = buildExternalChunkObjectKey(
      config.keyPrefix,
      projectId,
      sessionId,
      chunkIndex,
      Boolean(isKeyframe)
    );

    return {
      // Create-only: no overwriting a saved chunk, and no block staging past a single Put Blob
      url: await mintBlobSasUrl(config, objectKey, "c"),
      objectKey,
      method: "PUT" as const,
      headers: { "x-ms-blob-type": "BlockBlob" },
      expiresInSeconds: PAM_RECORDING_PRESIGNED_URL_EXPIRY_SECONDS
    };
  },

  mintPresignedGet: async ({ config, objectKey }) => ({
    url: await mintBlobSasUrl(config, objectKey, "r"),
    expiresInSeconds: PAM_RECORDING_PRESIGNED_URL_EXPIRY_SECONDS
  }),

  // A SAS can't bind the upload size the way an S3 presigned PUT does, so check it after the fact.
  verifyUploadedObject: async ({ config, objectKey, ciphertextBytes }) => {
    const { serviceClient, container } = getAzureAccess(config);
    let contentLength: number | undefined;
    try {
      ({ contentLength } = await serviceClient
        .getContainerClient(container)
        .getBlobClient(objectKey)
        .getProperties(azureCallOptions()));
    } catch (err) {
      if (err instanceof RestError && err.statusCode === 404) {
        throw new BadRequestError({ message: `Chunk object was not uploaded [objectKey=${objectKey}]` });
      }
      throw toAzureBadRequest(err, config, AzureRecordingAction.ReadChunk);
    }
    if (contentLength !== ciphertextBytes) {
      await serviceClient
        .getContainerClient(container)
        .getBlobClient(objectKey)
        .deleteIfExists(azureCallOptions())
        .catch((err: unknown) =>
          logger.warn(
            `Could not delete mis-sized Azure recording blob [objectKey=${objectKey}] [error=${describeAzureStorageError(err)}]`
          )
        );
      throw new BadRequestError({
        message: `Uploaded chunk size does not match [declared=${ciphertextBytes}, actual=${contentLength ?? "unknown"}]`
      });
    }
  },

  readObject: async ({ config, objectKey, maxBytes }) => {
    const { serviceClient, container } = getAzureAccess(config);
    try {
      const response = await serviceClient
        .getContainerClient(container)
        .getBlobClient(objectKey)
        .download(0, maxBytes, { abortSignal: AbortSignal.timeout(PAM_RECORDING_SERVER_READ_TIMEOUT_MS) });
      if (!response.readableStreamBody) {
        throw new BadRequestError({ message: `Recording object '${objectKey}' has no content` });
      }
      return await readUpTo(response.readableStreamBody as AsyncIterable<Uint8Array>, maxBytes);
    } catch (err) {
      if (err instanceof BadRequestError) throw err;
      throw toAzureBadRequest(err, config, AzureRecordingAction.ReadChunk);
    }
  },

  deleteSession: async ({ config, projectId, sessionId }) => {
    const { serviceClient, container } = getAzureAccess(config);
    const containerClient = serviceClient.getContainerClient(container);
    const prefix = `${normalizeKeyPrefix(config.keyPrefix)}${projectId}/${sessionId}/`;

    let pages = 0;
    for await (const page of containerClient.listBlobsFlat({ prefix }).byPage({ maxPageSize: DELETE_PAGE_SIZE })) {
      if (pages >= DELETE_MAX_PAGES) {
        logger.warn(
          { container, prefix },
          `Stopped deleting Azure recording blobs after ${DELETE_MAX_PAGES} pages [container=${container}]`
        );
        break;
      }
      pages += 1;
      await Promise.all(
        page.segment.blobItems.map((blob) =>
          containerClient.getBlobClient(blob.name).deleteIfExists(azureCallOptions())
        )
      );
    }
  }
});
