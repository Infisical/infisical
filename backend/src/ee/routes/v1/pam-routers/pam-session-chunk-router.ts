import RE2 from "re2";
import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { PAM_RECORDING_MAX_CHUNK_BYTES } from "@app/ee/services/pam-session-recording/pam-recording-constants";
import { PamRecordingStorageBackend } from "@app/ee/services/pam-session-recording/pam-recording-enums";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const GATEWAY_TOKEN_HEADER = "x-gateway-upload-token";

const ChunkPlaybackSchema = z.object({
  chunkIndex: z.number().int().nonnegative().max(999999),
  startElapsedMs: z.number(),
  endElapsedMs: z.number(),
  storageBackend: z.nativeEnum(PamRecordingStorageBackend),
  externalChunkObjectKey: z.string().nullable(),
  ciphertextSha256: z.string(),
  ciphertextBytes: z.number(),
  iv: z.string(),
  presignedGetUrl: z.string().nullable()
});

export const registerPamSessionChunkRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "POST",
    url: "/:sessionId/chunks/presigned-put",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "pamSessionChunkPresignedPut",
      description: "Request a presigned URL for uploading a session recording chunk",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({ sessionId: z.string().uuid().describe("The ID of the session") }),
      body: z.object({
        chunkIndex: z.number().int().nonnegative().max(999999).describe("Sequential chunk index"),
        ciphertextBytes: z.number().int().positive().describe("Size of the encrypted chunk in bytes"),
        isKeyframe: z.boolean().optional().describe("Whether this chunk is a keyframe")
      }),
      response: {
        200: z.object({
          url: z.string(),
          objectKey: z.string(),
          method: z.literal("PUT"),
          headers: z.record(z.string()).optional(),
          expiresInSeconds: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const uploadToken = req.headers[GATEWAY_TOKEN_HEADER];
      if (typeof uploadToken !== "string" || !uploadToken) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId: req.internalPamProjectId,
          event: {
            type: EventType.PAM_SESSION_UPLOAD_TOKEN_INVALID,
            metadata: { sessionId: req.params.sessionId, chunkIndex: req.body.chunkIndex }
          }
        });
        throw new BadRequestError({
          message: `Missing ${GATEWAY_TOKEN_HEADER} header: required for chunk upload`
        });
      }

      try {
        return await server.services.pamSessionChunk.requestPresignedPut(
          {
            sessionId: req.params.sessionId,
            chunkIndex: req.body.chunkIndex,
            ciphertextBytes: req.body.ciphertextBytes,
            isKeyframe: req.body.isKeyframe,
            uploadToken
          },
          req.actor
        );
      } catch (err) {
        const msg = (err as Error)?.message ?? "";
        if (msg.includes("Invalid upload token")) {
          await server.services.auditLog.createAuditLog({
            ...req.auditLogInfo,
            orgId: req.actor.orgId,
            projectId: req.internalPamProjectId,
            event: {
              type: EventType.PAM_SESSION_UPLOAD_TOKEN_INVALID,
              metadata: { sessionId: req.params.sessionId, chunkIndex: req.body.chunkIndex }
            }
          });
        }
        throw err;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/:sessionId/chunks",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "pamSessionRecordChunk",
      description: "Record a session recording chunk",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({ sessionId: z.string().uuid().describe("The ID of the session") }),
      body: z.object({
        chunkIndex: z.number().int().nonnegative().max(999999).describe("Sequential chunk index"),
        startElapsedMs: z
          .number()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER)
          .describe("Start time offset in milliseconds"),
        endElapsedMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).describe("End time offset in milliseconds"),
        ciphertextSha256: z.string().max(64).describe("SHA-256 hash of the ciphertext"),
        ciphertextBytes: z.number().int().positive().describe("Size of the encrypted chunk in bytes"),
        iv: z.string().max(32).describe("Initialization vector for decryption"),
        keyframeObjectKey: z
          .string()
          .max(1024)
          .nullable()
          .optional()
          .describe("Object key for the keyframe in storage"),
        keyframeSizeBytes: z
          .number()
          .int()
          .nonnegative()
          .max(PAM_RECORDING_MAX_CHUNK_BYTES)
          .nullable()
          .optional()
          .describe("Size of the keyframe"),
        ciphertext: z.string().optional().describe("Base64-encoded ciphertext for inline storage")
      }),
      response: {
        200: z.object({
          ok: z.literal(true),
          storageBackend: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const uploadToken = req.headers[GATEWAY_TOKEN_HEADER];
      if (typeof uploadToken !== "string" || !uploadToken) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId: req.internalPamProjectId,
          event: {
            type: EventType.PAM_SESSION_UPLOAD_TOKEN_INVALID,
            metadata: { sessionId: req.params.sessionId, chunkIndex: req.body.chunkIndex }
          }
        });
        throw new BadRequestError({
          message: `Missing ${GATEWAY_TOKEN_HEADER} header: required for chunk upload`
        });
      }

      let ciphertextBuf: Buffer | undefined;
      if (req.body.ciphertext) {
        const BASE64_RE = new RE2(/^[A-Za-z0-9+/]*={0,2}$/);
        if (!BASE64_RE.test(req.body.ciphertext)) {
          throw new BadRequestError({ message: "ciphertext must be valid base64" });
        }
        ciphertextBuf = Buffer.from(req.body.ciphertext, "base64");
      }

      let result;
      try {
        result = await server.services.pamSessionChunk.recordChunk(
          {
            sessionId: req.params.sessionId,
            chunkIndex: req.body.chunkIndex,
            startElapsedMs: req.body.startElapsedMs,
            endElapsedMs: req.body.endElapsedMs,
            ciphertextSha256Base64: req.body.ciphertextSha256,
            ciphertextBytes: req.body.ciphertextBytes,
            ivBase64: req.body.iv,
            keyframeObjectKey: req.body.keyframeObjectKey ?? undefined,
            keyframeSizeBytes: req.body.keyframeSizeBytes ?? undefined,
            ciphertext: ciphertextBuf,
            uploadToken
          },
          req.actor
        );
      } catch (err) {
        const msg = (err as Error)?.message ?? "";
        if (msg.includes("Invalid upload token")) {
          await server.services.auditLog.createAuditLog({
            ...req.auditLogInfo,
            orgId: req.actor.orgId,
            projectId: req.internalPamProjectId,
            event: {
              type: EventType.PAM_SESSION_UPLOAD_TOKEN_INVALID,
              metadata: { sessionId: req.params.sessionId, chunkIndex: req.body.chunkIndex }
            }
          });
        }
        throw err;
      }

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: result.projectId,
        event: {
          type: EventType.PAM_SESSION_CHUNK_UPLOAD,
          metadata: {
            sessionId: req.params.sessionId,
            accountId: result.accountId ?? undefined,
            chunkIndex: req.body.chunkIndex,
            storageBackend: result.storageBackend,
            ciphertextBytes: req.body.ciphertextBytes
          }
        }
      });

      await server.services.pamSessionActivity.queueChunkExport({
        orgId: req.actor.orgId,
        sessionId: req.params.sessionId,
        chunkIndex: req.body.chunkIndex
      });

      return { ok: true as const, storageBackend: result.storageBackend };
    }
  });

  server.route({
    method: "GET",
    url: "/:sessionId/playback",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "pamSessionPlayback",
      description: "Get playback data for a session recording",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({ sessionId: z.string().uuid().describe("The ID of the session") }),
      response: {
        200: z.object({
          sessionComplete: z.boolean(),
          sessionKey: z.string(),
          projectId: z.string(),
          storageBackend: z.string(),
          playbackLinkError: z.string().nullable(),
          chunks: z.array(ChunkPlaybackSchema)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const result = await server.services.pamSessionChunk.getSessionPlayback(
        req.params.sessionId,
        req.internalPamProjectId,
        req.actor
      );
      return {
        sessionComplete: result.sessionComplete,
        sessionKey: result.sessionKey,
        projectId: result.projectId,
        storageBackend: result.storageBackend,
        playbackLinkError: result.playbackLinkError,
        chunks: result.chunks
      };
    }
  });

  server.route({
    method: "GET",
    url: "/:sessionId/chunks/:chunkIndex/ciphertext",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "pamSessionChunkCiphertext",
      description: "Get the ciphertext for a specific recording chunk",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({
        sessionId: z.string().uuid().describe("The ID of the session"),
        chunkIndex: z.coerce.number().int().nonnegative().max(999999).describe("The chunk index to retrieve")
      })
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req, reply) => {
      const { ciphertext } = await server.services.pamSessionChunk.getChunkCiphertext(
        req.params.sessionId,
        req.params.chunkIndex,
        req.internalPamProjectId,
        req.actor
      );
      void reply.header("Content-Type", "application/octet-stream");
      void reply.header("Cache-Control", "no-store");
      return reply.send(ciphertext);
    }
  });

  server.route({
    method: "GET",
    url: "/recording-storage-backends",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "pamSessionRecordingStorageBackends",
      description: "List available recording storage backends",
      tags: [ApiDocsTags.PamSessions],
      response: {
        200: z.object({
          backends: z.array(z.string())
        })
      }
    },
    onRequest: verifyAuth([
      AuthMode.JWT,
      AuthMode.IDENTITY_ACCESS_TOKEN,
      AuthMode.GATEWAY_ACCESS_TOKEN,
      AuthMode.OAUTH
    ]),
    handler: async () => ({
      backends: Object.values(PamRecordingStorageBackend)
    })
  });
};
