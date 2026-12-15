import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { NotFoundError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn/array";
import { logger } from "@app/lib/logger";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { TAppConnection } from "@app/services/app-connection/app-connection-types";

import { THoneyTokenConfigDALFactory } from "../honey-token-config/honey-token-config-dal";
import { THoneyTokenDALFactory } from "./honey-token-dal";
import { HoneyTokenManagedBy, HoneyTokenStatus, HoneyTokenType } from "./honey-token-enums";
import { HONEY_TOKEN_RESOURCE_TYPE } from "./honey-token-events";
import { getHoneyTokenServiceHooksByType, HONEY_TOKEN_PROVIDER_MAP } from "./honey-token-provider-fns";
import { THoneyTokenCredentialTarget, THoneyTokenProviderHooksDep } from "./honey-token-service-types";
import { getHoneyTokenConfig } from "./honey-token-types";

// Managed tokens all live in one shared AWS account, so an org deletion must not burst its IAM rate limit.
const REVOKE_BATCH_SIZE = 5;

type THoneyTokenCleanupServiceFactoryDep = {
  honeyTokenDAL: Pick<
    THoneyTokenDALFactory,
    "findUnrevokedByProjectIdForCleanup" | "findUnrevokedByOrgTreeForCleanup" | "update" | "transaction"
  >;
  honeyTokenConfigDAL: Pick<THoneyTokenConfigDALFactory, "findOne">;
  alertLifecycleService: Pick<TAlertLifecycleService, "within">;
} & THoneyTokenProviderHooksDep;

export type THoneyTokenCleanupRow = Awaited<ReturnType<THoneyTokenDALFactory["findFolderlessForCleanup"]>>[number];

export const honeyTokenCleanupLogContext = (honeyToken: THoneyTokenCleanupRow) =>
  `[honeyTokenId=${honeyToken.id}] [projectId=${honeyToken.projectId}] [orgId=${honeyToken.orgId}]`;

export type THoneyTokenCleanupServiceFactory = ReturnType<typeof honeyTokenCleanupServiceFactory>;

export const honeyTokenCleanupServiceFactory = ({
  honeyTokenDAL,
  honeyTokenConfigDAL,
  kmsDataKeyService,
  instanceConfigService,
  appConnectionDAL,
  alertLifecycleService,
  queueService,
  honeyTokenOpenAIProjectDAL
}: THoneyTokenCleanupServiceFactoryDep) => {
  const providerHooksByType = getHoneyTokenServiceHooksByType({
    queueService,
    honeyTokenOpenAIProjectDAL,
    kmsDataKeyService,
    instanceConfigService,
    appConnectionDAL,
    honeyTokenDAL,
    honeyTokenConfigDAL
  });

  const $fetchConnection = async (orgId: string, type: HoneyTokenType, connectionId?: string) => {
    const resolvedConnectionId = connectionId ?? (await honeyTokenConfigDAL.findOne({ orgId, type }))?.connectionId;
    const rawConnection = resolvedConnectionId ? await appConnectionDAL.findById(resolvedConnectionId) : null;
    return rawConnection ? decryptAppConnection(rawConnection, kmsDataKeyService) : null;
  };

  // Resolves each connection once, however many tokens are revoked through it. A token that recorded the
  // connection it was created with is revoked through that one, since the org's current connection may reach
  // another account. The credentials are encrypted with the project's KMS key, so every caller must run while the
  // project is still live.
  const $createRevoker = () => {
    const connectionByKey = new Map<string, Promise<TAppConnection | null>>();

    const findConnection = (orgId: string, type: HoneyTokenType, connectionId?: string) => {
      const key = connectionId ?? `${orgId}:${type}`;
      let connection = connectionByKey.get(key);
      if (!connection) {
        connection = $fetchConnection(orgId, type, connectionId);
        connectionByKey.set(key, connection);
      }
      return connection;
    };

    return async (honeyToken: THoneyTokenCleanupRow) => {
      if (!Object.hasOwn(HONEY_TOKEN_PROVIDER_MAP, honeyToken.type)) {
        throw new NotFoundError({ message: `Unsupported honey token type '${honeyToken.type}'` });
      }
      const type = honeyToken.type as HoneyTokenType;

      const config = getHoneyTokenConfig(honeyToken);
      let target: THoneyTokenCredentialTarget = { managedBy: HoneyTokenManagedBy.Instance };
      if (config.managedBy === HoneyTokenManagedBy.Organization) {
        const appConnection = await findConnection(honeyToken.orgId, type, config.connectionId);
        if (!appConnection) {
          throw new NotFoundError({ message: "Organization has no honey token connection" });
        }
        target = { managedBy: HoneyTokenManagedBy.Organization, appConnection };
      }

      const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId: honeyToken.projectId
      });
      const credentials = JSON.parse(
        decryptor({ cipherTextBlob: honeyToken.encryptedCredentials }).toString()
      ) as Record<string, string>;

      await providerHooksByType[type].revokeCredentials({ target, credentials, config });
    };
  };

  // Best effort: a provider failure is logged and never blocks the delete. The rows are left for the project's
  // cascade to remove, so if the delete itself fails the tokens are still there, marked revoked.
  const $revokeHoneyToken = async (honeyTokens: THoneyTokenCleanupRow[], reason: string) => {
    if (!honeyTokens.length) return;

    const revoke = $createRevoker();
    const revokedIds: string[] = [];
    for (const batch of chunkArray(honeyTokens, REVOKE_BATCH_SIZE)) {
      // eslint-disable-next-line no-await-in-loop
      const results = await Promise.allSettled(batch.map((honeyToken) => revoke(honeyToken)));
      results.forEach((result, i) => {
        if (result.status === "fulfilled") {
          revokedIds.push(batch[i].id);
          return;
        }
        logger.error(
          { err: result.reason as unknown },
          `honey-token-cleanup: could not revoke honey token on ${reason} ${honeyTokenCleanupLogContext(batch[i])}`
        );
      });
    }

    if (revokedIds.length) {
      await honeyTokenDAL.transaction(async (tx) => {
        await honeyTokenDAL.update(
          { $in: { id: revokedIds } },
          { status: HoneyTokenStatus.Revoked, revokedAt: new Date() },
          tx
        );
        await alertLifecycleService
          .within(sealKnexTransaction(tx))
          .deleteAlertsForDeletedResources({ resourceType: HONEY_TOKEN_RESOURCE_TYPE, resourceIds: revokedIds });
      });
    }
  };

  // Runs before the project is soft-deleted: after that its KMS key no longer resolves and the credentials
  // cannot be decrypted.
  const revokeProjectHoneyTokens = async (projectId: string) =>
    $revokeHoneyToken(await honeyTokenDAL.findUnrevokedByProjectIdForCleanup(projectId), "project deletion");

  // Runs before the org row is deleted: the cascade drops the honey token configuration and the app
  // connection needed to reach the provider.
  const revokeOrgHoneyTokens = async (orgId: string) =>
    $revokeHoneyToken(await honeyTokenDAL.findUnrevokedByOrgTreeForCleanup(orgId), "org deletion");

  const revokeHoneyToken = async (honeyToken: THoneyTokenCleanupRow) => $createRevoker()(honeyToken);

  return {
    revokeProjectHoneyTokens,
    revokeOrgHoneyTokens,
    revokeHoneyToken
  };
};
