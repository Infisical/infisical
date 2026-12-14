import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { HoneyTokenManagedBy } from "../honey-token-enums";
import { THoneyTokenProviderHooks, THoneyTokenProviderHooksDep } from "../honey-token-service-types";
import { getHoneyTokenConfig } from "../honey-token-types";
import { getOpenAIHoneyTokenAdminApiKey, queueOpenAIHoneyTokenProjectLockdown } from "./honey-token-openai-config-fns";
import {
  createOpenAIHoneyTokenServiceAccount,
  deleteOpenAIHoneyTokenServiceAccount,
  findOpenAIProjectKeysNotFromHoneyTokens,
  getOpenAIErrorMessage,
  isOpenAIProjectArchivedError,
  listOpenAIProjectApiKeys
} from "./honey-token-openai-fns";
import { OpenAIHoneyTokenDecryptedCredentialsSchema } from "./honey-token-openai-types";

const parseCredentials = (value: unknown) => {
  const result = OpenAIHoneyTokenDecryptedCredentialsSchema.safeParse(value);
  if (!result.success) {
    throw new BadRequestError({ message: "Invalid OpenAI honey token credentials" });
  }
  return result.data;
};

// Locking a project down stops every key in it, so it only ever happens to a project nothing else uses.
const $assertProjectHoldsOnlyHoneyTokenKeys = async (adminApiKey: string, projectId: string) => {
  let apiKeys;
  try {
    apiKeys = await listOpenAIProjectApiKeys(adminApiKey, projectId);
  } catch (error) {
    throw new BadRequestError({
      message: isOpenAIProjectArchivedError(error)
        ? `The OpenAI project '${projectId}' is archived, so it can't hold honey tokens. Choose another project or create a new one.`
        : `Failed to read the OpenAI project '${projectId}' with the selected connection: ${getOpenAIErrorMessage(error)}`
    });
  }

  const foreignKeys = findOpenAIProjectKeysNotFromHoneyTokens(apiKeys);
  if (foreignKeys.length) {
    throw new BadRequestError({
      message: `The OpenAI project '${projectId}' has ${foreignKeys.length} API key${foreignKeys.length === 1 ? "" : "s"} that honey tokens did not create. Honey tokens set every rate limit of their project to 0, which would stop those keys. Choose a project nothing else uses, or create a new one.`
    });
  }
};

export const honeyTokenOpenAIProviderHooksFactory = ({
  kmsDataKeyService,
  queueService
}: THoneyTokenProviderHooksDep): THoneyTokenProviderHooks => ({
  prepareCreate: async ({ config, getAppConnection }) => {
    if (config.managedBy !== HoneyTokenManagedBy.Organization) {
      throw new BadRequestError({
        message:
          "OpenAI honey tokens can only be created in your organization's own OpenAI account. Create it with `managedBy` set to `organization`."
      });
    }
    if (!config.connectionId || !config.openaiProjectId) {
      throw new BadRequestError({
        message:
          "OpenAI honey tokens need `connectionId` (an organization-level OpenAI connection) and `openaiProjectId` (an OpenAI project nothing else uses)."
      });
    }

    const appConnection = await getAppConnection(config.connectionId);

    return {
      target: { managedBy: HoneyTokenManagedBy.Organization, appConnection },
      orgConnection: null,
      rowConfig: {
        managedBy: HoneyTokenManagedBy.Organization,
        connectionId: config.connectionId,
        openaiProjectId: config.openaiProjectId
      }
    };
  },
  // Revokes through the connection and project the token was created in.
  getRevokeTarget: async ({ honeyToken, getAppConnection }) => {
    const { connectionId } = getHoneyTokenConfig(honeyToken);
    if (!connectionId) {
      throw new BadRequestError({
        message: "This OpenAI honey token does not record the connection it was created with"
      });
    }

    return { managedBy: HoneyTokenManagedBy.Organization, appConnection: await getAppConnection(connectionId) };
  },
  // The project's lockdown is queued rather than awaited: until it finishes, the key's 1-cent spend limit is what
  // stops it from running models.
  createCredentials: async (target, rowConfig) => {
    if (
      target.managedBy !== HoneyTokenManagedBy.Organization ||
      !rowConfig.openaiProjectId ||
      !rowConfig.connectionId
    ) {
      throw new BadRequestError({ message: "OpenAI honey tokens need an organization-level OpenAI connection" });
    }

    const adminApiKey = getOpenAIHoneyTokenAdminApiKey(target.appConnection);
    await $assertProjectHoldsOnlyHoneyTokenKeys(adminApiKey, rowConfig.openaiProjectId);

    const credentials = await createOpenAIHoneyTokenServiceAccount(adminApiKey, rowConfig.openaiProjectId);

    // Throwing now would leave the new key behind with no row to find it by; the next poll locks the project down.
    await queueOpenAIHoneyTokenProjectLockdown(queueService, {
      orgId: target.appConnection.orgId,
      connectionId: rowConfig.connectionId,
      projectId: rowConfig.openaiProjectId
    }).catch((error: unknown) => {
      logger.error(
        { err: error },
        `honey-token-openai: failed to queue the project lockdown [projectId=${rowConfig.openaiProjectId}]`
      );
    });

    return { credentials, tokenIdentifier: credentials.keyId };
  },
  revokeCredentials: async ({ target, credentials, config }) => {
    if (target.managedBy !== HoneyTokenManagedBy.Organization || !config.openaiProjectId) {
      throw new BadRequestError({ message: "This OpenAI honey token does not record the project it was created in" });
    }

    const { serviceAccountId } = parseCredentials(credentials);
    await deleteOpenAIHoneyTokenServiceAccount(
      getOpenAIHoneyTokenAdminApiKey(target.appConnection),
      config.openaiProjectId,
      serviceAccountId
    );
  },
  getCredentialsForDisplay: async ({ encryptedCredentials, projectId }) => {
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    const { apiKey } = parseCredentials(JSON.parse(decryptor({ cipherTextBlob: encryptedCredentials }).toString()));
    return { apiKey };
  }
});
