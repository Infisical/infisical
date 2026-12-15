import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, InternalServerError, NotFoundError, UnauthorizedError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { isDefaultStorageConfigured } from "@app/services/object-storage/object-storage-default-fns";
import { ObjectStorageError } from "@app/services/object-storage/object-storage-errors";
import { isS3DirectoryBucket } from "@app/services/object-storage/object-storage-path-fns";
import { TObjectStorageServiceFactory } from "@app/services/object-storage/object-storage-service";
import { ObjectStorageType } from "@app/services/object-storage/object-storage-types";

import { TAgentVaultLlmUsageDALFactory } from "../agent-vault-llm-usage/agent-vault-llm-usage-dal";
import { priceChunkLlmUsage } from "../agent-vault-llm-usage/agent-vault-llm-usage-fns";
import { TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import { isOrphanedSession, isSessionOwnedBy } from "../agent-vault-session/agent-vault-session-fns";
import { TAgentVaultSessionStatsDALFactory } from "../agent-vault-session/agent-vault-session-stats-dal";
import { AgentVaultProxyType, AgentVaultSessionSource } from "../agent-vault/agent-vault-enums";
import { TAgentVaultSessionLogConfigDALFactory } from "./agent-vault-session-log-config-dal";
import {
  AGENT_VAULT_SESSION_LOG_CHUNK_ID_TIME_TOLERANCE_MS,
  AGENT_VAULT_SESSION_LOG_CLOCK_SKEW_MS,
  AGENT_VAULT_SESSION_LOG_FEED_MAX_ENTRIES,
  AGENT_VAULT_SESSION_LOG_FEED_TTL_SECONDS,
  AGENT_VAULT_SESSION_LOG_LATE_CHUNK_GRACE_MS,
  AGENT_VAULT_SESSION_LOG_MAX_CHUNK_AGE_MS,
  AGENT_VAULT_SESSION_LOG_MAX_PAGE_BYTES,
  AGENT_VAULT_SESSION_LOG_MAX_PAGE_CHUNKS,
  AGENT_VAULT_SESSION_LOG_PRESIGN_EXPIRY_SECONDS,
  AGENT_VAULT_SESSION_LOG_RANGE_MARGIN_MS,
  AGENT_VAULT_SESSION_LOG_STORAGE_NEEDS_ADMIN_MESSAGE,
  AGENT_VAULT_SESSION_LOG_STORAGE_UNAVAILABLE_MESSAGE
} from "./agent-vault-session-log-constants";
import { encodeHistoryCursor, encodeTailCursor, SESSION_LOG_FEED_START } from "./agent-vault-session-log-cursor-fns";
import {
  AGENT_VAULT_SESSION_LOG_STORAGE_UNAVAILABLE,
  AgentVaultSessionLogErrorName
} from "./agent-vault-session-log-enums";
import {
  AgentVaultSessionLogsNamespace,
  buildSessionLogObjectName,
  chunkIdTimeMs,
  getChunkDecisionProperties,
  parseSessionLogObjectKey,
  toRev
} from "./agent-vault-session-log-fns";
import {
  getSessionLogEntitlement,
  getSessionLogNotOnPlanMessage,
  getSessionLogRetentionDays
} from "./agent-vault-session-log-license-fns";
import { TAgentVaultSessionLogDisabledReason } from "./agent-vault-session-log-schemas";
import { unwrapSessionLogKey } from "./agent-vault-session-log-secrets";
import {
  describeStorageFailure,
  getEffectiveSessionLogConfig,
  isSameSessionLogStorage,
  TEffectiveSessionLogConfig,
  toEffectiveSessionLogConfig,
  toSessionLogSettingsState,
  toSessionLogStorageColumns,
  toSessionLogStorageHttpError,
  toStorageConfig,
  TPreviousSessionLogStorage,
  TSessionLogStorage
} from "./agent-vault-session-log-storage-fns";
import {
  TAgentVaultSessionLogScoped,
  TAgentVaultSessionScoped,
  TCreateChunkUploadUrlDTO,
  TListSessionLogsDTO,
  TTailSessionLogsDTO,
  TUpdateSessionLogSettingsDTO
} from "./agent-vault-session-log-types";

type TAgentVaultSessionLogServiceFactoryDep = {
  agentVaultSessionLogConfigDAL: Pick<
    TAgentVaultSessionLogConfigDALFactory,
    "findOne" | "findByProjectIdFromPrimary" | "upsert"
  >;
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "findOne">;
  agentVaultSessionStatsDAL: Pick<TAgentVaultSessionStatsDALFactory, "transaction" | "claimChunk" | "addChunkCounts">;
  agentVaultLlmUsageDAL: Pick<TAgentVaultLlmUsageDALFactory, "addChunkUsage">;
  agentVaultProxyDAL: Pick<TAgentVaultProxyDALFactory, "findByIdWithOrg">;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAgentVaultPermission">;
  kmsDataKeyService: TKmsDataKeyService;
  licenseService: TLicenseService;
  keyStore: Pick<TKeyStoreFactory, "streamAdd" | "streamRange">;
  objectStorage: Pick<TObjectStorageServiceFactory, "at">;
};

export type TAgentVaultSessionLogServiceFactory = ReturnType<typeof agentVaultSessionLogServiceFactory>;

const $openSessionLogLocation = async (
  objectStorage: TAgentVaultSessionLogServiceFactoryDep["objectStorage"],
  storage: TSessionLogStorage,
  orgId: string
) => {
  const location = await objectStorage.at(toStorageConfig(storage)).forOrg(orgId);
  return { bucket: location.bucket, namespace: location.namespace(AgentVaultSessionLogsNamespace) };
};

const $openSessionLogFolder = async (
  objectStorage: TAgentVaultSessionLogServiceFactoryDep["objectStorage"],
  storage: TSessionLogStorage,
  orgId: string,
  sessionId: string
) => {
  const { bucket, namespace } = await $openSessionLogLocation(objectStorage, storage, orgId);
  return { bucket, folder: namespace.folder({ sessionId }) };
};

type TSessionLogFolder = Awaited<ReturnType<typeof $openSessionLogFolder>>["folder"];

export const agentVaultSessionLogServiceFactory = ({
  agentVaultSessionLogConfigDAL,
  agentVaultSessionDAL,
  agentVaultSessionStatsDAL,
  agentVaultLlmUsageDAL,
  agentVaultProxyDAL,
  appConnectionDAL,
  appConnectionService,
  accessBundlePermissionService,
  kmsDataKeyService,
  licenseService,
  keyStore,
  objectStorage
}: TAgentVaultSessionLogServiceFactoryDep) => {
  const $requireSettingsPermission = async (
    { projectId, ctx }: TAgentVaultSessionLogScoped,
    action: ProjectPermissionActions.Read | ProjectPermissionActions.Edit
  ) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert({ action, subject: ProjectPermissionSub.Settings });
  };

  // The storage a save replaced, named for the audit log while its connection still exists.
  const $describePreviousStorage = async (storage: TSessionLogStorage): Promise<TPreviousSessionLogStorage> => {
    if (storage.type === ObjectStorageType.Default) {
      return {
        storageType: storage.type,
        appConnectionId: null,
        appConnectionName: null,
        bucket: null,
        region: null,
        keyPrefix: null
      };
    }
    return {
      storageType: storage.type,
      appConnectionId: storage.appConnectionId,
      appConnectionName: (await appConnectionDAL.findById(storage.appConnectionId))?.name ?? null,
      bucket: storage.bucket,
      region: storage.region,
      keyPrefix: storage.keyPrefix
    };
  };

  const createChunkUploadUrl = async ({ proxyId, sessionId, chunk }: TCreateChunkUploadUrlDTO) => {
    // Older CLIs send the IV here instead of writing it into the object, so nothing they upload could be opened.
    if (chunk.iv !== undefined) {
      throw new BadRequestError({
        message:
          "This proxy's Infisical CLI is too old to record session logs. Update the Infisical CLI on this machine."
      });
    }

    const sessionNotFound = () => new NotFoundError({ message: "Session not found" });

    const proxy = await agentVaultProxyDAL.findByIdWithOrg(proxyId);
    if (!proxy) throw sessionNotFound();

    const session = await agentVaultSessionDAL.findOne({ id: sessionId, projectId: proxy.projectId });
    if (!session) throw sessionNotFound();
    // An MCP gateway only ever carries apps' sessions and a proxy only agents', so any other pairing is a session this
    // caller never served.
    const servesSource =
      proxy.type === AgentVaultProxyType.McpGateway ? AgentVaultSessionSource.App : AgentVaultSessionSource.Token;
    if (session.source !== servesSource) throw sessionNotFound();

    const now = new Date();
    // Deleting the owner nulls it through the FK, which fires the update trigger, so updatedAt is when it happened.
    const retirements = [
      session.revokedAt,
      session.expiresAt && session.expiresAt <= now ? session.expiresAt : null,
      isOrphanedSession(session) ? session.updatedAt : null
    ]
      .filter((at): at is Date => Boolean(at))
      .map((at) => at.getTime());
    const retiredAt = retirements.length ? Math.min(...retirements) : null;

    if (retiredAt !== null && now.getTime() - retiredAt > AGENT_VAULT_SESSION_LOG_LATE_CHUNK_GRACE_MS) {
      throw new UnauthorizedError({ message: "Session ended too long ago to accept session logs" });
    }

    const config = await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, proxy.projectId, {
      fromPrimary: true
    });
    if (!config?.enabled) {
      throw new BadRequestError({
        name: AgentVaultSessionLogErrorName.Disabled,
        message: "Session logs are disabled"
      });
    }

    const { entitlement, plan } = await getSessionLogEntitlement(licenseService, proxy.orgId, config.storage.type);
    if (entitlement === "unlicensed") {
      throw new BadRequestError({
        name: AgentVaultSessionLogErrorName.Disabled,
        message: getSessionLogNotOnPlanMessage(config.storage.type)
      });
    }

    const aheadMs = chunk.endedAt.getTime() - now.getTime();
    if (aheadMs > AGENT_VAULT_SESSION_LOG_CLOCK_SKEW_MS) {
      throw new BadRequestError({
        name: AgentVaultSessionLogErrorName.ClockSkew,
        message: `This proxy's clock is about ${Math.round(aheadMs / 60_000)} minutes ahead of Infisical's. Its clock must be within ${AGENT_VAULT_SESSION_LOG_CLOCK_SKEW_MS / 60_000} minutes for session logs to be recorded`
      });
    }
    if (-aheadMs > AGENT_VAULT_SESSION_LOG_MAX_CHUNK_AGE_MS) {
      throw new BadRequestError({
        name: AgentVaultSessionLogErrorName.ClockSkew,
        message: `This proxy's clock is more than ${AGENT_VAULT_SESSION_LOG_MAX_CHUNK_AGE_MS / (24 * 60 * 60_000)} days behind Infisical's. Fix its clock for session logs to be recorded`
      });
    }
    if (
      Math.abs(chunkIdTimeMs(chunk.chunkId) - chunk.endedAt.getTime()) >
      AGENT_VAULT_SESSION_LOG_CHUNK_ID_TIME_TOLERANCE_MS
    ) {
      throw new BadRequestError({ message: "The chunk ID's time must match the chunk's endedAt" });
    }

    let upload: { key: string; url: string };
    let bucket: string;
    try {
      const opened = await $openSessionLogFolder(objectStorage, config.storage, proxy.orgId, session.id);
      bucket = opened.bucket;
      upload = await opened.folder.presignPut({
        name: buildSessionLogObjectName({ proxyId, chunkId: chunk.chunkId }),
        bytes: chunk.ciphertextBytes,
        // The proxy sends it unpadded; S3 wants the padded form
        sha256Base64: `${chunk.ciphertextSha256}=`,
        expiresInSeconds: AGENT_VAULT_SESSION_LOG_PRESIGN_EXPIRY_SECONDS,
        retentionDays: getSessionLogRetentionDays(plan)
      });
    } catch (error) {
      // A 400 would read to the proxy as a malformed chunk to drop; storage that can't be used is worth a retry. The
      // detail can name the connection and AWS account, and whoever runs the proxy may not be an admin. The daily
      // cap's 429 passes through, and the proxy retries it the next minute.
      if (!(error instanceof ObjectStorageError)) throw error;
      logger.warn(error, `agentVaultSessionLog: could not use session log storage [proxyId=${proxyId}]`);
      throw new InternalServerError({
        message:
          config.storage.type === ObjectStorageType.Default
            ? "Session logs can't reach default storage right now. The proxy keeps the chunk and retries."
            : "Session logs can't use their AWS connection right now. An Agent Vault admin can check it in Settings."
      });
    }

    // Not awaited: the Redis client queues commands while Redis is down instead of failing, and an upload must
    // never wait on the live view. Started before returning, so the entry is sent ahead of the response.
    void keyStore
      .streamAdd(
        KeyStorePrefixes.AgentVaultSessionLogFeed(session.id),
        "*",
        { key: upload.key, bucket, bytes: String(chunk.ciphertextBytes) },
        AGENT_VAULT_SESSION_LOG_FEED_MAX_ENTRIES,
        AGENT_VAULT_SESSION_LOG_FEED_TTL_SECONDS,
        true
      )
      .catch((error) =>
        logger.warn(error, `agentVaultSessionLog: could not add a chunk to the live feed [sessionId=${session.id}]`)
      );

    // The proxy's own counts and LLM usage, unchecked, since Infisical never opens a chunk. Usage is priced now, against
    // today's list prices. A chunk counts once even when the proxy asks for a new upload link for it. Not awaited, for
    // the same reason as the live feed.
    const { recordCount, llmUsage } = chunk;
    if (recordCount !== undefined || llmUsage) {
      void agentVaultSessionStatsDAL
        .transaction(async (tx) => {
          if (!(await agentVaultSessionStatsDAL.claimChunk(session.id, proxyId, chunk.chunkId, tx))) return;
          if (recordCount !== undefined) {
            await agentVaultSessionStatsDAL.addChunkCounts(
              session.id,
              { requests: recordCount, brokered: getChunkDecisionProperties(chunk).brokered ?? null },
              tx
            );
          }
          if (llmUsage) await agentVaultLlmUsageDAL.addChunkUsage(session.id, priceChunkLlmUsage(llmUsage), tx);
        })
        .catch((error) =>
          logger.warn(error, `agentVaultSessionLog: could not add a chunk's counts [sessionId=${session.id}]`)
        );
    }

    return {
      chunkId: chunk.chunkId,
      uploadUrl: upload.url,
      expiresInSeconds: AGENT_VAULT_SESSION_LOG_PRESIGN_EXPIRY_SECONDS,
      orgId: proxy.orgId,
      storageType: config.storage.type
    };
  };

  const $loadSessionLogs = async ({ projectId, ctx, sessionId }: TAgentVaultSessionScoped) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert({
      action: ProjectPermissionAgentVaultSessionActions.Read,
      subject: ProjectPermissionSub.AgentVaultSessions
    });

    const session = await agentVaultSessionDAL.findOne({ id: sessionId, projectId });
    if (
      !session ||
      (!isSessionOwnedBy(ctx, session) &&
        permission.cannot({
          action: ProjectPermissionAgentVaultSessionActions.ReadAny,
          subject: ProjectPermissionSub.AgentVaultSessions
        }))
    ) {
      throw new NotFoundError({ message: `Session with ID '${sessionId}' not found` });
    }

    const config = await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, projectId, {
      fromPrimary: false
    });

    // Reads return no logs while session logs are off, or while the plan doesn't include the storage in use. Unlike
    // most paid features, which read from Infisical's database, each read here is a billed S3 request for whoever owns
    // the bucket, so reading needs the same plan as recording.
    let disabledReason: TAgentVaultSessionLogDisabledReason | null = null;
    if (!config?.enabled) disabledReason = "off";
    else if (
      (await getSessionLogEntitlement(licenseService, ctx.org.id, config.storage.type)).entitlement === "unlicensed"
    ) {
      disabledReason = "not-on-plan";
    }

    const sessionLogs = {
      enabled: disabledReason === null,
      disabledReason,
      storageType: config?.storage.type ?? null,
      isRecordable: Boolean(session.encryptedSessionLogKey),
      sessionKey: null as string | null
    };
    const seesStorageCause = permission.can({
      action: ProjectPermissionActions.Read,
      subject: ProjectPermissionSub.Settings
    });
    return { session, config: disabledReason ? null : config, seesStorageCause, sessionLogs };
  };

  // An external storage failure names the bucket and connection, so only those who can read the session log settings
  // see the cause. Default storage's message is the same for everyone, since no org admin can fix it.
  const $toStorageUnavailable = (error: unknown, seesStorageCause: boolean, sessionId: string) => {
    if (!(error instanceof ObjectStorageError)) return error;
    logger.warn(error, `agentVaultSessionLog: could not read session logs [sessionId=${sessionId}]`);
    const { isTemporary, message } = describeStorageFailure(error, "read");
    let shownMessage = message;
    if (!seesStorageCause && error.storageType === ObjectStorageType.External) {
      shownMessage = isTemporary
        ? AGENT_VAULT_SESSION_LOG_STORAGE_UNAVAILABLE_MESSAGE
        : AGENT_VAULT_SESSION_LOG_STORAGE_NEEDS_ADMIN_MESSAGE;
    }
    return toSessionLogStorageHttpError({
      isTemporary,
      message: shownMessage,
      name: AGENT_VAULT_SESSION_LOG_STORAGE_UNAVAILABLE
    });
  };

  const $presignChunks = async (
    keyScope: { projectId: string; sessionId: string; encryptedSessionLogKey: Buffer },
    folder: TSessionLogFolder,
    found: { key: string; chunkId: string; proxyId: string; ciphertextBytes: number }[]
  ) => {
    const chunks = await Promise.all(
      found.map(async ({ key, chunkId, proxyId, ciphertextBytes }) => ({
        chunkId,
        proxyId,
        ciphertextBytes,
        presignedGetUrl: await folder.presignGet(key, AGENT_VAULT_SESSION_LOG_PRESIGN_EXPIRY_SECONDS)
      }))
    );
    const sessionKey = await unwrapSessionLogKey(keyScope, kmsDataKeyService);
    return { chunks, sessionKey: sessionKey.toString("base64") };
  };

  const listSessionLogs = async ({ cursor, from, to, ...scope }: TListSessionLogsDTO) => {
    if (from && to && from > to) {
      throw new BadRequestError({ message: "The 'from' time must be before the 'to' time" });
    }

    const { session, config, seesStorageCause, sessionLogs } = await $loadSessionLogs(scope);
    if (!config || !session.encryptedSessionLogKey) return { sessionLogs, chunks: [], nextCursor: null };

    try {
      // The stored id, not the route's: Postgres matches a uuid in any case, but S3 keys and the key's scope don't.
      const { folder } = await $openSessionLogFolder(objectStorage, config.storage, scope.ctx.org.id, session.id);

      let startAfter: string | undefined;
      if (cursor !== undefined) startAfter = `${folder.prefix}${cursor}`;
      else if (to) startAfter = `${folder.prefix}${toRev(to.getTime() + AGENT_VAULT_SESSION_LOG_RANGE_MARGIN_MS)}`;

      const listed = await folder.list({ startAfter, maxKeys: AGENT_VAULT_SESSION_LOG_MAX_PAGE_CHUNKS });

      const found: Parameters<typeof $presignChunks>[2] = [];
      let pageBytes = 0;
      let consumed = 0;
      let isBeforeRange = false;
      for (const object of listed.objects) {
        if (found.length && pageBytes + object.size > AGENT_VAULT_SESSION_LOG_MAX_PAGE_BYTES) break;
        const parsed = parseSessionLogObjectKey(folder.prefix, object.key);
        if (parsed && from && parsed.lastRecordAt < from) {
          isBeforeRange = true;
          break;
        }
        consumed += 1;
        if (parsed) {
          found.push({ ...parsed, key: object.key, ciphertextBytes: object.size });
          pageBytes += object.size;
        }
      }

      const hasMore = !isBeforeRange && consumed > 0 && (consumed < listed.objects.length || listed.isTruncated);
      const nextCursor = hasMore
        ? encodeHistoryCursor(listed.objects[consumed - 1].key.slice(folder.prefix.length))
        : null;
      if (!found.length) return { sessionLogs, chunks: [], nextCursor };

      const { chunks, sessionKey } = await $presignChunks(
        {
          projectId: scope.projectId,
          sessionId: session.id,
          encryptedSessionLogKey: session.encryptedSessionLogKey
        },
        folder,
        found
      );
      return { sessionLogs: { ...sessionLogs, sessionKey }, chunks, nextCursor };
    } catch (error) {
      throw $toStorageUnavailable(error, seesStorageCause, session.id);
    }
  };

  const tailSessionLogs = async ({ cursor = SESSION_LOG_FEED_START, ...scope }: TTailSessionLogsDTO) => {
    const { session, config, seesStorageCause, sessionLogs } = await $loadSessionLogs(scope);
    const unchanged = { sessionLogs, chunks: [], nextCursor: encodeTailCursor(cursor) };
    if (!config || !session.encryptedSessionLogKey) return unchanged;

    const entries = await keyStore.streamRange(
      KeyStorePrefixes.AgentVaultSessionLogFeed(session.id),
      `(${cursor}`,
      "+"
    );
    if (!entries.length) return unchanged;

    // Fails rather than advancing, so the caller's cursor stays put and a short outage loses nothing. After a longer
    // one the feed has moved on, and the chunks show on the next full read.
    try {
      const { bucket, folder } = await $openSessionLogFolder(
        objectStorage,
        config.storage,
        scope.ctx.org.id,
        session.id
      );

      // Every entry, repeats included: the browser reads a full feed from the count, and dedupes by chunk itself.
      // Entries from another bucket or folder are from before a storage change, and reads only show current storage.
      const found: Parameters<typeof $presignChunks>[2] = [];
      entries.forEach(([, fieldValues]) => {
        const fields = new Map<string, string>();
        for (let i = 0; i + 1 < fieldValues.length; i += 2) fields.set(fieldValues[i], fieldValues[i + 1]);
        const key = fields.get("key");
        if (!key || fields.get("bucket") !== bucket) return;
        const parsed = parseSessionLogObjectKey(folder.prefix, key);
        const ciphertextBytes = Number(fields.get("bytes"));
        if (parsed && Number.isSafeInteger(ciphertextBytes)) found.push({ ...parsed, key, ciphertextBytes });
      });

      const nextCursor = encodeTailCursor(entries[entries.length - 1][0]);
      if (!found.length) return { sessionLogs, chunks: [], nextCursor };

      const { chunks, sessionKey } = await $presignChunks(
        {
          projectId: scope.projectId,
          sessionId: session.id,
          encryptedSessionLogKey: session.encryptedSessionLogKey
        },
        folder,
        found
      );
      return { sessionLogs: { ...sessionLogs, sessionKey }, chunks, nextCursor };
    } catch (error) {
      throw $toStorageUnavailable(error, seesStorageCause, session.id);
    }
  };

  const getSessionLogSettings = async ({ projectId, ctx }: TAgentVaultSessionLogScoped) => {
    await $requireSettingsPermission({ projectId, ctx }, ProjectPermissionActions.Read);

    return toSessionLogSettingsState(
      await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, projectId, { fromPrimary: false })
    );
  };

  // Health and the CORS probe only run for external storage that's on and on the plan. Otherwise nothing is recorded or
  // shown, so a storage problem isn't something an admin needs to fix.
  // Default storage belongs to whoever runs the instance, so its problems are logged at boot and never shown to an org.
  const $isExternalStorageInUse = async (config: TEffectiveSessionLogConfig, orgId: string) =>
    config.storage.type === ObjectStorageType.External &&
    config.enabled &&
    (await getSessionLogEntitlement(licenseService, orgId, config.storage.type)).entitlement === "licensed";

  const getSessionLogHealth = async ({ projectId, ctx }: TAgentVaultSessionLogScoped) => {
    await $requireSettingsPermission({ projectId, ctx }, ProjectPermissionActions.Read);

    const config = await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, projectId, {
      fromPrimary: false
    });

    let connectionError: string | null = null;
    if (config && (await $isExternalStorageInUse(config, ctx.org.id))) {
      try {
        const { namespace } = await $openSessionLogLocation(objectStorage, config.storage, ctx.org.id);
        await namespace.listAccess();
      } catch (error) {
        logger.warn(error, `agentVaultSessionLog: session log storage check failed [projectId=${projectId}]`);
        connectionError =
          error instanceof ObjectStorageError
            ? describeStorageFailure(error, "check").message
            : "Couldn't check the AWS connection. Try again.";
      }
    }

    return {
      health: {
        connectionError
      }
    };
  };

  const getSessionLogCorsProbe = async ({ projectId, ctx }: TAgentVaultSessionLogScoped) => {
    await $requireSettingsPermission({ projectId, ctx }, ProjectPermissionActions.Read);

    const config = await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, projectId, {
      fromPrimary: false
    });
    if (!config || !(await $isExternalStorageInUse(config, ctx.org.id))) return { probe: null };

    try {
      const { namespace } = await $openSessionLogLocation(objectStorage, config.storage, ctx.org.id);
      return {
        probe: {
          url: await namespace.presignCorsProbe(AGENT_VAULT_SESSION_LOG_PRESIGN_EXPIRY_SECONDS),
          expiresInSeconds: AGENT_VAULT_SESSION_LOG_PRESIGN_EXPIRY_SECONDS
        }
      };
    } catch (error) {
      if (!(error instanceof ObjectStorageError)) throw error;
      throw toSessionLogStorageHttpError(describeStorageFailure(error, "check"));
    }
  };

  const updateSessionLogSettings = async ({ projectId, ctx, ...body }: TUpdateSessionLogSettingsDTO) => {
    await $requireSettingsPermission({ projectId, ctx }, ProjectPermissionActions.Edit);

    const current = await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, projectId, {
      fromPrimary: true
    });

    // Turning off forgets the storage, which frees an AWS connection to be deleted. The row stays, saying off: with
    // nothing saved, session logs are on in default storage. Turning off is never gated by the plan.
    if (!body.enabled) {
      const [saved] = await agentVaultSessionLogConfigDAL.upsert(
        [{ projectId, enabled: false, ...toSessionLogStorageColumns({ type: ObjectStorageType.Default }) }],
        "projectId"
      );
      const previous = current?.enabled ? await $describePreviousStorage(current.storage) : null;
      return {
        ...toSessionLogSettingsState(toEffectiveSessionLogConfig(saved, isDefaultStorageConfigured())),
        appConnectionName: null,
        previous
      };
    }

    const nextStorage: TSessionLogStorage =
      body.storage.type === ObjectStorageType.External
        ? { ...body.storage, keyPrefix: body.storage.keyPrefix || null }
        : { type: ObjectStorageType.Default };
    if (nextStorage.type === ObjectStorageType.Default && !isDefaultStorageConfigured()) {
      throw new BadRequestError({ message: "This instance doesn't offer default storage" });
    }

    // Choosing, changing or turning on a storage needs that storage on the plan.
    const isStorageChange = !isSameSessionLogStorage(nextStorage, current?.storage);
    const isTurningOn = !(current?.isSaved && current.enabled);
    if (isStorageChange || isTurningOn) {
      const { entitlement } = await getSessionLogEntitlement(licenseService, ctx.org.id, nextStorage.type);
      if (entitlement === "unlicensed")
        throw new BadRequestError({ message: getSessionLogNotOnPlanMessage(nextStorage.type) });
    }

    let validatedConnection: { name: string } | null = null;
    if (nextStorage.type === ObjectStorageType.External) {
      const currentExternal = current?.storage.type === ObjectStorageType.External ? current.storage : null;
      // Only when the bucket changes, so settings that already hold a directory bucket can still be saved.
      if (nextStorage.bucket !== currentExternal?.bucket && isS3DirectoryBucket(nextStorage.bucket)) {
        throw new BadRequestError({
          message:
            "Session logs need a general purpose S3 bucket. Directory buckets (names ending in --x-s3) aren't supported."
        });
      }

      // Any new use of the connection is revalidated, destination changes included, or an admin who may not use it
      // could point it at their own bucket.
      const usesConnectionAnew = isStorageChange || !current?.enabled;
      if (usesConnectionAnew) {
        validatedConnection = await appConnectionService.validateAppConnectionUsageById(
          AppConnection.AWS,
          { connectionId: nextStorage.appConnectionId, projectId },
          ctx
        );

        try {
          const { namespace } = await $openSessionLogLocation(objectStorage, nextStorage, ctx.org.id);
          await namespace.check();
        } catch (error) {
          if (!(error instanceof ObjectStorageError)) throw error;
          logger.warn(error, `agentVaultSessionLog: session log bucket check failed [projectId=${projectId}]`);
          throw toSessionLogStorageHttpError(describeStorageFailure(error, "check"));
        }
      }
    }

    // Only storage that was on counts as replaced: an off row holds default columns but no storage.
    const previous = isStorageChange && current?.enabled ? await $describePreviousStorage(current.storage) : null;

    // An upsert, not a create or update chosen from the effective settings: a saved default row on an instance that
    // lost its bucket has no effective settings but still holds the project's unique row.
    const [saved] = await agentVaultSessionLogConfigDAL.upsert(
      [{ projectId, enabled: true, ...toSessionLogStorageColumns(nextStorage) }],
      "projectId"
    );

    let appConnectionName: string | null = null;
    if (validatedConnection) {
      appConnectionName = validatedConnection.name;
    } else if (saved.appConnectionId) {
      appConnectionName = (await appConnectionDAL.findById(saved.appConnectionId))?.name ?? null;
    }

    return {
      ...toSessionLogSettingsState(toEffectiveSessionLogConfig(saved, isDefaultStorageConfigured())),
      appConnectionName,
      previous
    };
  };

  return {
    createChunkUploadUrl,
    listSessionLogs,
    tailSessionLogs,
    getSessionLogSettings,
    getSessionLogHealth,
    getSessionLogCorsProbe,
    updateSessionLogSettings
  };
};
