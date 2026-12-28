import { z } from "zod";

import {
  getOpenAIErrorMessage,
  isOpenAIProjectArchivedError,
  OpenAIClient
} from "@app/domains/platform/app-connections/ce/module";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { HoneyTokenManagedBy } from "../honey-token-enums";
import { THoneyTokenProviderHooks, THoneyTokenProviderHooksDep } from "../honey-token-service-types";
import {
  createOpenAIHoneyTokenServiceAccount,
  deleteOpenAIHoneyTokenServiceAccount,
  findOpenAIProjectKeysNotFromHoneyTokens
} from "./honey-token-openai-fns";
import { getOpenAIHoneyTokenClient, queueOpenAIHoneyTokenProjectLockdown } from "./honey-token-openai-shared-fns";
import {
  OpenAIHoneyTokenCreateConfigSchema,
  OpenAIHoneyTokenDecryptedCredentialsSchema,
  OpenAIHoneyTokenRowConfigSchema
} from "./honey-token-openai-types";

const parseCredentials = (value: unknown) => {
  const result = OpenAIHoneyTokenDecryptedCredentialsSchema.safeParse(value);
  if (!result.success) {
    throw new BadRequestError({ message: "Invalid OpenAI honey token credentials" });
  }
  return result.data;
};

// Locking a project down stops every key in it, so it only ever happens to a project nothing else uses.
const $assertProjectHoldsOnlyHoneyTokenKeys = async (client: OpenAIClient, projectId: string) => {
  let apiKeys;
  try {
    apiKeys = await client.listApiKeys(projectId);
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
      message: `The OpenAI project '${projectId}' has ${foreignKeys.length} API key${foreignKeys.length === 1 ? "" : "s"} that honey tokens did not create. Honey tokens set every rate limit of their project to 0, which would stop those keys. Remove those keys in OpenAI, or create a new project for honey tokens.`
    });
  }
};

const PendingConfigSchema = z.object({
  connectionId: z.string(),
  openaiProjectId: z.string().optional(),
  newOpenAIProjectName: z.string().optional()
});

export const honeyTokenOpenAIProviderHooksFactory = ({
  kmsDataKeyService,
  queueService,
  honeyTokenDAL
}: THoneyTokenProviderHooksDep): THoneyTokenProviderHooks => ({
  prepareCreate: async ({ config, orgId, getAppConnection }) => {
    const { connectionId, openaiProjectId, newOpenAIProjectName } = OpenAIHoneyTokenCreateConfigSchema.parse(config);
    const appConnection = await getAppConnection(connectionId);

    // A decoy key can read everything in its project, so an existing project is accepted only when Infisical
    // created it for an earlier honey token; nothing anyone can change in OpenAI decides that.
    if (
      openaiProjectId &&
      !(await honeyTokenDAL.isOpenAIProjectInUse({ orgId, connectionId: appConnection.id, openaiProjectId }))
    ) {
      throw new BadRequestError({
        message: `The OpenAI project '${openaiProjectId}' isn't used by any honey token of this organization with the selected connection. Create a new project for this honey token instead.`
      });
    }

    return {
      target: { managedBy: HoneyTokenManagedBy.Organization, appConnection },
      orgConnection: null,
      // The stored ID, not the request's spelling: the delete guard and the poll match it as text inside JSON.
      pendingConfig: { connectionId: appConnection.id, openaiProjectId, newOpenAIProjectName }
    };
  },
  // Revokes through the connection and project the token was created in.
  getRevokeTarget: async ({ honeyToken, getAppConnection }) => {
    const { connectionId } = OpenAIHoneyTokenRowConfigSchema.parse(honeyToken.config);

    return { managedBy: HoneyTokenManagedBy.Organization, appConnection: await getAppConnection(connectionId) };
  },
  // The project's lockdown is queued rather than awaited: until it finishes, the key's $1 monthly spend limit is
  // what stops it from running models.
  createCredentials: async (target, pendingConfig) => {
    if (target.managedBy !== HoneyTokenManagedBy.Organization) {
      throw new BadRequestError({ message: "OpenAI honey tokens need an organization-level OpenAI connection" });
    }
    const { connectionId, openaiProjectId, newOpenAIProjectName } = PendingConfigSchema.parse(pendingConfig);
    const client = getOpenAIHoneyTokenClient(target.appConnection);

    let projectId: string;
    if (newOpenAIProjectName) {
      try {
        const project = await client.createProject(newOpenAIProjectName);
        if (!project.id) throw new Error("OpenAI returned a project without an ID");
        projectId = project.id;
      } catch (error) {
        throw new BadRequestError({
          message: `Failed to create the OpenAI project with the selected connection: ${getOpenAIErrorMessage(error)}`
        });
      }
    } else {
      projectId = openaiProjectId as string;
      await $assertProjectHoldsOnlyHoneyTokenKeys(client, projectId);
    }

    // A project created above stays in OpenAI if this fails, since OpenAI projects can only be archived; it holds
    // no key, so it is harmless.
    const credentials = await createOpenAIHoneyTokenServiceAccount(client, projectId);

    // Throwing now would leave the new key behind with no row to find it by; the next poll locks the project down.
    await queueOpenAIHoneyTokenProjectLockdown(queueService, {
      orgId: target.appConnection.orgId,
      connectionId,
      projectId
    }).catch((error: unknown) => {
      logger.error({ err: error }, `honey-token-openai: failed to queue the project lockdown [projectId=${projectId}]`);
    });

    return {
      credentials,
      tokenIdentifier: credentials.keyId,
      providerConfig: { connectionId, openaiProjectId: projectId }
    };
  },
  revokeCredentials: async ({ target, credentials, config: rowConfig }) => {
    if (target.managedBy !== HoneyTokenManagedBy.Organization) {
      throw new BadRequestError({ message: "OpenAI honey tokens need an organization-level OpenAI connection" });
    }
    const config = OpenAIHoneyTokenRowConfigSchema.parse(rowConfig);

    const { serviceAccountId } = parseCredentials(credentials);
    await deleteOpenAIHoneyTokenServiceAccount(
      getOpenAIHoneyTokenClient(target.appConnection),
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
