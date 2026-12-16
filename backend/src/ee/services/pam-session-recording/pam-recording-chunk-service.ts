import RE2 from "re2";

import { TPamSessions } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PamResourcePermissionActions, TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { OrgServiceActor } from "@app/lib/types";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";

import { PamTemplateSettingsSchema } from "../pam-account-template/pam-account-template-schemas";
import { TPamAccountDALFactory } from "../pam-account/pam-account-dal";
import { TPamSessionDALFactory } from "../pam-session/pam-session-dal";
import { publishPamSessionTerminated, sendPamSessionCancellationSignal } from "../pam-session/pam-session-fns";
import { PamProductRole, PamSessionStatus } from "../pam/pam-enums";
import { checkAccountAccess, verifyProductMembership } from "../pam/pam-permission";
import { isExternalRecordingBackend, PAM_RECORDING_BACKEND_DETAILS } from "./pam-recording-backends";
import { TPamSessionEventChunkDALFactory } from "./pam-recording-chunk-dal";
import { buildExternalRecordingConfig, getRecordingLocation } from "./pam-recording-config-fns";
import {
  PAM_RECORDING_MAX_CHUNK_BYTES,
  PAM_RECORDING_MAX_POSTGRES_BYTES_PER_SESSION,
  PAM_RECORDING_MAX_SERVER_READ_BYTES
} from "./pam-recording-constants";
import { PamRecordingStorageBackend } from "./pam-recording-enums";
import { decryptRecordingChunk, decryptSessionKey, verifyGatewayUploadToken } from "./pam-recording-secrets";
import { PAM_RECORDING_STORAGE_FACTORY_MAP } from "./pam-recording-storage-factory";
import { buildExternalChunkObjectKey, TPamRecordingResolvedConfig } from "./pam-recording-storage-types";

type TPamSessionChunkServiceFactoryDep = {
  pamSessionDAL: TPamSessionDALFactory;
  pamSessionEventChunkDAL: TPamSessionEventChunkDALFactory;
  pamAccountDAL: Pick<TPamAccountDALFactory, "findByIdWithDetails">;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiryNX" | "incrementByWithExpiry" | "deleteItem">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  eventBusService: Pick<TEventBusService, "publish">;
};

export type TPamSessionChunkServiceFactory = ReturnType<typeof pamSessionChunkServiceFactory>;

function assertGatewayActor(actor: OrgServiceActor) {
  if (actor.type !== ActorType.IDENTITY && actor.type !== ActorType.GATEWAY) {
    throw new ForbiddenRequestError({ message: "Only gateways can perform this action" });
  }
}

export const pamSessionChunkServiceFactory = ({
  pamSessionDAL,
  pamSessionEventChunkDAL,
  pamAccountDAL,
  projectPermissionService,
  pamPermissionService,
  kmsDataKeyService,
  instanceConfigService,
  appConnectionDAL,
  keyStore,
  gatewayConnectionService,
  auditLogService,
  eventBusService
}: TPamSessionChunkServiceFactoryDep) => {
  // A running byte total per session, so the backstop never re-sums every chunk row on each upload.
  const getSessionPostgresBytes = async (sessionId: string) => {
    const key = KeyStorePrefixes.PamPostgresRecordingBytesBySession(sessionId);
    const cached = await keyStore.getItem(key);
    if (cached !== null) return Number(cached);
    const total = await pamSessionEventChunkDAL.sumPostgresBytesBySessionId(sessionId);
    // Set only if absent: a racing fill must never overwrite an increment another upload already applied.
    await keyStore.setItemWithExpiryNX(key, KeyStoreTtls.PamPostgresRecordingSessionBytesInSeconds, total);
    return Number((await keyStore.getItem(key)) ?? total);
  };

  const countSavedPostgresBytes = async (sessionId: string, ciphertextBytes: number) => {
    const key = KeyStorePrefixes.PamPostgresRecordingBytesBySession(sessionId);
    try {
      const total = await keyStore.incrementByWithExpiry(
        key,
        ciphertextBytes,
        KeyStoreTtls.PamPostgresRecordingSessionBytesInSeconds
      );
      // The key expired before this increment, so it holds only this chunk; drop it to re-sum on the next upload.
      if (total <= ciphertextBytes) await keyStore.deleteItem(key);
    } catch (err) {
      logger.error({ sessionId, err }, `Failed to count saved recording bytes [sessionId=${sessionId}]`);
      await keyStore.deleteItem(key).catch((deleteErr: unknown) => {
        logger.error({ sessionId, err: deleteErr }, `Failed to reset recording byte count [sessionId=${sessionId}]`);
      });
    }
  };

  const resolveRecordingConfig = async (accountId: string): Promise<TPamRecordingResolvedConfig | null> => {
    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account) return null;

    const templateParsed = account.templateSettings
      ? PamTemplateSettingsSchema.safeParse(account.templateSettings)
      : null;
    if (!templateParsed?.success) return null;

    const backend = templateParsed.data.recordingStorageBackend;
    if (!isExternalRecordingBackend(backend)) {
      return { backend: PamRecordingStorageBackend.Postgres, keyPrefix: null };
    }

    const connectionId = account.recordingConnectionId ?? account.templateRecordingConnectionId;
    const location = getRecordingLocation(backend, account.settingsOverrides, account.templateSettings);
    if (!connectionId || !location) return null;

    const raw = await appConnectionDAL.findById(connectionId);
    if (!raw) {
      logger.warn({ connectionId, accountId }, `Recording app connection not found [connectionId=${connectionId}]`);
      return null;
    }

    const appConnection = await decryptAppConnection(raw, kmsDataKeyService);
    return buildExternalRecordingConfig(location, appConnection, instanceConfigService);
  };
  const checkSessionViewAccess = async (
    session: { accountId?: string | null; projectId: string },
    ctx: TActorContext
  ) => {
    if (!session.accountId) {
      const productPermission = await verifyProductMembership(projectPermissionService, session.projectId, ctx);
      if (!productPermission.hasRole({ slug: PamProductRole.Admin })) {
        throw new ForbiddenRequestError({
          message: "Only a project admin can access a session whose account has been deleted"
        });
      }
      return;
    }

    const account = await pamAccountDAL.findByIdWithDetails(session.accountId);
    if (!account) {
      throw new NotFoundError({ message: "Account not found" });
    }

    await checkAccountAccess(
      pamPermissionService,
      session.accountId,
      account.folderId,
      session.projectId,
      PamResourcePermissionActions.ViewSessions,
      ctx
    );
  };
  const requestPresignedPut = async (
    {
      sessionId,
      chunkIndex,
      ciphertextBytes,
      isKeyframe,
      uploadToken
    }: {
      sessionId: string;
      chunkIndex: number;
      ciphertextBytes: number;
      isKeyframe?: boolean;
      uploadToken: string;
    },
    actor: OrgServiceActor
  ) => {
    assertGatewayActor(actor);

    if (ciphertextBytes <= 0 || ciphertextBytes > PAM_RECORDING_MAX_CHUNK_BYTES) {
      throw new BadRequestError({
        message: `Chunk size out of range [bytes=${ciphertextBytes}, max=${PAM_RECORDING_MAX_CHUNK_BYTES}]`
      });
    }

    const session = await pamSessionDAL.findById(sessionId);
    if (!session) throw new NotFoundError({ message: `Session ${sessionId} not found` });

    if (actor.type === ActorType.GATEWAY && session.gatewayId && session.gatewayId !== actor.id) {
      throw new ForbiddenRequestError({ message: "Gateway not authorized for this session" });
    }
    if (actor.type === ActorType.IDENTITY && session.gatewayIdentityId && session.gatewayIdentityId !== actor.id) {
      throw new ForbiddenRequestError({ message: "Identity not authorized for this session" });
    }

    verifyGatewayUploadToken(uploadToken, session.gatewayUploadTokenHash ?? null);

    const config = session.accountId ? await resolveRecordingConfig(session.accountId) : null;
    if (!config || config.backend === PamRecordingStorageBackend.Postgres) {
      throw new BadRequestError({
        message:
          "Account is not configured for object-storage recordings. Gateway should POST ciphertext to /chunks instead."
      });
    }

    const provider = PAM_RECORDING_STORAGE_FACTORY_MAP[config.backend]();
    const presigned = await provider.mintPresignedPut({
      config,
      projectId: session.projectId,
      sessionId,
      chunkIndex,
      ciphertextBytes,
      isKeyframe
    });

    return presigned;
  };

  const recordChunk = async (
    {
      sessionId,
      chunkIndex,
      startElapsedMs,
      endElapsedMs,
      ciphertextSha256Base64,
      ciphertextBytes,
      ivBase64,
      keyframeObjectKey,
      keyframeSizeBytes,

      // For Postgres backend, the gateway POSTs the ciphertext bytes inline
      ciphertext,
      uploadToken
    }: {
      sessionId: string;
      chunkIndex: number;
      startElapsedMs: number;
      endElapsedMs: number;
      ciphertextSha256Base64: string;
      ciphertextBytes: number;
      ivBase64: string;
      keyframeObjectKey?: string;
      keyframeSizeBytes?: number;
      ciphertext?: Buffer;
      uploadToken: string;
    },
    actor: OrgServiceActor
  ) => {
    assertGatewayActor(actor);

    const session = await pamSessionDAL.findById(sessionId);
    if (!session) throw new NotFoundError({ message: `Session ${sessionId} not found` });

    if (actor.type === ActorType.GATEWAY && session.gatewayId && session.gatewayId !== actor.id) {
      throw new ForbiddenRequestError({ message: "Gateway not authorized for this session" });
    }
    if (actor.type === ActorType.IDENTITY && session.gatewayIdentityId && session.gatewayIdentityId !== actor.id) {
      throw new ForbiddenRequestError({ message: "Identity not authorized for this session" });
    }

    verifyGatewayUploadToken(uploadToken, session.gatewayUploadTokenHash ?? null);

    if (ciphertextBytes <= 0 || ciphertextBytes > PAM_RECORDING_MAX_CHUNK_BYTES) {
      throw new BadRequestError({
        message: `Chunk size out of range [bytes=${ciphertextBytes}, max=${PAM_RECORDING_MAX_CHUNK_BYTES}]`
      });
    }

    const BASE64_RE = new RE2(/^[A-Za-z0-9+/]*={0,2}$/);
    if (!BASE64_RE.test(ciphertextSha256Base64) || !BASE64_RE.test(ivBase64)) {
      throw new BadRequestError({ message: "Invalid base64 in chunk metadata" });
    }
    const ciphertextSha256 = Buffer.from(ciphertextSha256Base64, "base64");
    const iv = Buffer.from(ivBase64, "base64");
    if (ciphertextSha256.length !== 32) {
      throw new BadRequestError({ message: "ciphertextSha256 must be 32 bytes (sha256 digest)" });
    }
    if (iv.length !== 12) {
      throw new BadRequestError({ message: "iv must be 12 bytes (AES-GCM standard)" });
    }

    const config = session.accountId ? await resolveRecordingConfig(session.accountId) : null;
    const backend = config?.backend ?? PamRecordingStorageBackend.Postgres;

    // A repeat of a committed chunk changes nothing, and checking it could delete the committed blob
    const committedChunk = await pamSessionEventChunkDAL.transaction((tx) =>
      pamSessionEventChunkDAL.findByChunkIndex(sessionId, chunkIndex, tx)
    );
    if (committedChunk) {
      return { ok: true as const, projectId: session.projectId, accountId: session.accountId, storageBackend: backend };
    }

    if (backend === PamRecordingStorageBackend.Postgres) {
      if (!ciphertext) {
        throw new BadRequestError({
          message: "Postgres backend requires the ciphertext bytes to be POSTed inline"
        });
      }
      if (ciphertext.length !== ciphertextBytes) {
        throw new BadRequestError({
          message: `Declared ciphertextBytes does not match body length [declared=${ciphertextBytes}, actual=${ciphertext.length}]`
        });
      }

      if ((await getSessionPostgresBytes(sessionId)) + ciphertextBytes > PAM_RECORDING_MAX_POSTGRES_BYTES_PER_SESSION) {
        // A session must not keep running unrecorded, so reaching the limit ends it.
        const sessionActorId = session.identityId ?? session.userId;
        if (await pamSessionDAL.terminateSessionById(sessionId)) {
          publishPamSessionTerminated(eventBusService, sessionId);
          if (session.gatewayId && sessionActorId) {
            sendPamSessionCancellationSignal({
              sessionId,
              gatewayId: session.gatewayId,
              accountType: session.accountType,
              actorId: sessionActorId,
              actorType: session.identityId ? ActorType.IDENTITY : ActorType.USER,
              actorEmail: session.actorEmail,
              gatewayConnectionService
            });
          }
          await auditLogService
            .createAuditLog({
              projectId: session.projectId,
              actor: { type: ActorType.PLATFORM, metadata: {} },
              event: {
                type: EventType.PAM_SESSION_TERMINATE,
                metadata: {
                  sessionId,
                  accountId: session.accountId ?? undefined,
                  accountName: session.accountName,
                  sessionDescription: `${session.actorName || session.actorEmail} on ${session.accountName}, started ${new Date(session.createdAt).toISOString()}`,
                  reason: "Session recording reached the limit for recordings stored in Infisical"
                }
              }
            })
            .catch((err) => logger.error(err, `PAM recording limit audit log write failed [sessionId=${sessionId}]`));
        }
        throw new BadRequestError({
          name: "PAM_RECORDING_SESSION_STORAGE_EXCEEDED",
          message: `Session recording reached the ${PAM_RECORDING_MAX_POSTGRES_BYTES_PER_SESSION / 1_000_000_000} GB limit for recordings stored in Infisical, so the session was ended [sessionId=${sessionId}]`
        });
      }
    }

    const isExternal = isExternalRecordingBackend(backend);
    const externalChunkObjectKey = isExternal
      ? buildExternalChunkObjectKey(config?.keyPrefix, session.projectId, sessionId, chunkIndex, false)
      : null;

    const externalKeyframeObjectKey =
      isExternal && keyframeObjectKey
        ? buildExternalChunkObjectKey(config?.keyPrefix, session.projectId, sessionId, chunkIndex, true)
        : null;

    const { verifyUploadedObject } = PAM_RECORDING_STORAGE_FACTORY_MAP[backend]();
    if (config && verifyUploadedObject && externalChunkObjectKey) {
      await verifyUploadedObject({ config, objectKey: externalChunkObjectKey, ciphertextBytes });
      if (externalKeyframeObjectKey) {
        if (!keyframeSizeBytes || keyframeSizeBytes <= 0 || keyframeSizeBytes > PAM_RECORDING_MAX_CHUNK_BYTES) {
          throw new BadRequestError({
            message: `Keyframe size out of range [bytes=${keyframeSizeBytes ?? 0}, max=${PAM_RECORDING_MAX_CHUNK_BYTES}]`
          });
        }
        await verifyUploadedObject({
          config,
          objectKey: externalKeyframeObjectKey,
          ciphertextBytes: keyframeSizeBytes
        });
      }
    }

    try {
      const inserted = await pamSessionEventChunkDAL.insertIgnoreDuplicate({
        sessionId,
        chunkIndex,
        startElapsedMs,
        endElapsedMs,
        storageBackend: backend,
        encryptedEventsBlob: backend === PamRecordingStorageBackend.Postgres ? (ciphertext ?? null) : null,
        externalChunkObjectKey,
        chunkSizeBytes: isExternal ? ciphertextBytes : null,
        externalKeyframeObjectKey,
        keyframeSizeBytes: keyframeSizeBytes ?? null,
        ciphertextSha256,
        ciphertextBytes,
        iv
      });
      if (inserted && backend === PamRecordingStorageBackend.Postgres) {
        await countSavedPostgresBytes(sessionId, ciphertextBytes);
      }
    } catch (err) {
      logger.error(
        { sessionId, chunkIndex, err },
        `Chunk insert failed [sessionId=${sessionId}] [chunkIndex=${chunkIndex}]`
      );
      throw err;
    }

    return { ok: true as const, projectId: session.projectId, accountId: session.accountId, storageBackend: backend };
  };

  const getSessionPlayback = async (sessionId: string, projectId: string, actor: TActorContext) => {
    const session = await pamSessionDAL.findById(sessionId);
    if (!session || session.projectId !== projectId)
      throw new NotFoundError({ message: `Session ${sessionId} not found` });

    await checkSessionViewAccess(session, actor);

    const sessionComplete = session.status !== PamSessionStatus.Active && session.status !== PamSessionStatus.Starting;

    if (!session.encryptedSessionKey) {
      throw new NotFoundError({ message: `No recording available for session ${sessionId}` });
    }

    const sessionKey = await decryptSessionKey({
      projectId: session.projectId,
      sessionId,
      encryptedSessionKey: session.encryptedSessionKey,
      kmsDataKeyService
    });

    const chunks = await pamSessionEventChunkDAL.findAllBySessionId(sessionId);

    let presignedGetByObjectKey: Record<string, { url: string }> = {};
    let config: TPamRecordingResolvedConfig | null = null;
    let playbackLinkError: string | null = null;
    try {
      config = session.accountId ? await resolveRecordingConfig(session.accountId) : null;
      if (config && isExternalRecordingBackend(config.backend)) {
        const provider = PAM_RECORDING_STORAGE_FACTORY_MAP[config.backend]();
        const resolved = config;
        const minted = await Promise.all(
          chunks
            .filter((c) => c.storageBackend === resolved.backend && c.externalChunkObjectKey)
            .map(async (c) => {
              const presigned = await provider.mintPresignedGet({
                config: resolved,
                objectKey: c.externalChunkObjectKey as string
              });
              return [c.externalChunkObjectKey as string, { url: presigned.url }] as const;
            })
        );
        presignedGetByObjectKey = Object.fromEntries(minted);
      }
    } catch (err) {
      // Chunks stored in Postgres still play; the external ones come back without a link
      logger.error(
        { err, sessionId },
        `Could not create playback links for external recording chunks [sessionId=${sessionId}]`
      );
      playbackLinkError =
        err instanceof BadRequestError
          ? err.message
          : "Infisical could not create links to this recording's external storage. Check the recording connection and storage settings of the session's account template.";
    }

    const strandedChunk = chunks.find(
      (c) => isExternalRecordingBackend(c.storageBackend) && c.storageBackend !== config?.backend
    );
    if (!playbackLinkError && strandedChunk && isExternalRecordingBackend(strandedChunk.storageBackend)) {
      const storeName = PAM_RECORDING_BACKEND_DETAILS[strandedChunk.storageBackend].name;
      playbackLinkError = session.accountId
        ? `Parts of this recording are stored in ${storeName}, but the account's template no longer stores recordings there, so they can't be played back.`
        : `Parts of this recording are stored in ${storeName}, and the session's account was deleted, so Infisical no longer has the connection to play them back.`;
    }

    return {
      sessionKey: sessionKey.toString("base64"),
      sessionComplete,
      projectId: session.projectId,
      storageBackend: config?.backend ?? PamRecordingStorageBackend.Postgres,
      playbackLinkError,
      chunks: chunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        startElapsedMs: Number(c.startElapsedMs),
        endElapsedMs: Number(c.endElapsedMs),
        storageBackend: c.storageBackend as PamRecordingStorageBackend,
        externalChunkObjectKey: c.externalChunkObjectKey ?? null,
        ciphertextSha256: c.ciphertextSha256.toString("base64"),
        ciphertextBytes: Number(c.ciphertextBytes),
        iv: c.iv.toString("base64"),
        presignedGetUrl: c.externalChunkObjectKey
          ? (presignedGetByObjectKey[c.externalChunkObjectKey]?.url ?? null)
          : null
      }))
    };
  };

  const getChunkCiphertext = async (sessionId: string, chunkIndex: number, projectId: string, actor: TActorContext) => {
    const session = await pamSessionDAL.findById(sessionId);
    if (!session || session.projectId !== projectId)
      throw new NotFoundError({ message: `Session ${sessionId} not found` });

    await checkSessionViewAccess(session, actor);

    const chunk = await pamSessionEventChunkDAL.findByChunkIndex(sessionId, chunkIndex);
    if (!chunk) throw new NotFoundError({ message: `Chunk ${chunkIndex} not found` });
    if (chunk.storageBackend !== PamRecordingStorageBackend.Postgres) {
      throw new BadRequestError({
        message:
          "This part of the recording is in external storage, and Infisical could not create a link to it. Check the recording connection and storage settings of the session's account template."
      });
    }
    if (!chunk.encryptedEventsBlob) {
      throw new BadRequestError({ message: "Chunk has no inline ciphertext" });
    }
    return { ciphertext: chunk.encryptedEventsBlob };
  };

  // Server-side only, so no actor check. Null means a retry won't help.
  const readChunkEvents = async ({
    session,
    chunkIndex
  }: {
    session: Pick<TPamSessions, "id" | "projectId" | "accountId" | "encryptedSessionKey">;
    chunkIndex: number;
  }): Promise<{ events: unknown[] } | { tooLarge: true } | null> => {
    if (!session.encryptedSessionKey) return null;

    const chunk = await pamSessionEventChunkDAL.findByChunkIndex(session.id, chunkIndex);
    if (!chunk) {
      // Likely replica lag behind the insert, so let the caller retry.
      throw new NotFoundError({ message: `Recording chunk ${chunkIndex} of session ${session.id} not found` });
    }

    const declaredBytes = Number(chunk.ciphertextBytes);
    if (declaredBytes > PAM_RECORDING_MAX_SERVER_READ_BYTES) return { tooLarge: true };

    let ciphertext: Buffer;
    if (chunk.storageBackend === PamRecordingStorageBackend.Postgres) {
      if (!chunk.encryptedEventsBlob) return null;
      ciphertext = chunk.encryptedEventsBlob;
    } else {
      const config = session.accountId ? await resolveRecordingConfig(session.accountId) : null;
      if (!config || config.backend !== chunk.storageBackend || !chunk.externalChunkObjectKey) {
        logger.warn(
          `Recording chunk is in external storage the account no longer points to [sessionId=${session.id}] [chunkIndex=${chunkIndex}]`
        );
        return null;
      }
      // The extra byte reveals an object larger than declared.
      ciphertext = await PAM_RECORDING_STORAGE_FACTORY_MAP[config.backend]().readObject({
        config,
        objectKey: chunk.externalChunkObjectKey,
        maxBytes: declaredBytes + 1
      });
    }

    if (ciphertext.length !== declaredBytes) {
      logger.warn(
        `Recording chunk doesn't match its declared size [sessionId=${session.id}] [chunkIndex=${chunkIndex}] [declared=${declaredBytes}] [read=${ciphertext.length}]`
      );
      return null;
    }

    const sessionKey = await decryptSessionKey({
      projectId: session.projectId,
      sessionId: session.id,
      encryptedSessionKey: session.encryptedSessionKey,
      kmsDataKeyService
    });

    try {
      const plaintext = decryptRecordingChunk({
        sessionKey,
        projectId: session.projectId,
        sessionId: session.id,
        chunkIndex,
        storageBackend: chunk.storageBackend,
        iv: chunk.iv,
        ciphertext
      });
      const events: unknown = JSON.parse(plaintext.toString("utf8"));
      if (!Array.isArray(events)) throw new Error("Chunk plaintext is not a JSON array");
      return { events: events as unknown[] };
    } catch (error) {
      logger.error(
        error,
        `Recording chunk could not be decrypted [sessionId=${session.id}] [chunkIndex=${chunkIndex}]`
      );
      return null;
    }
  };

  return { requestPresignedPut, recordChunk, getSessionPlayback, getChunkCiphertext, readChunkEvents };
};
