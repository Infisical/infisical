import type WebSocket from "ws";
import z from "zod";

import { PamSessionsSchema } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { OrgAiAccess } from "@app/domains/platform/ai/ce/module";
import { TokenType, type UserAccountsModule } from "@app/domains/platform/user-accounts/ce/module";
import { EventType, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { hostPattern } from "@app/ee/services/pam-account/pam-account-schemas";
import { PamRecordingStorageBackend } from "@app/ee/services/pam-session-recording/pam-recording-enums";
import { PamAccessMethod, PamAccountType, PamSessionStatus } from "@app/ee/services/pam/pam-enums";
import { PamPolicyRulesSchema } from "@app/ee/services/pam/pam-policies";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { isUserSessionAuth } from "@app/server/plugins/auth/inject-identity";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

const SanitizedSessionSchema = PamSessionsSchema.pick({
  id: true,
  accountId: true,
  accountType: true,
  accountName: true,
  userId: true,
  identityId: true,
  actorName: true,
  actorEmail: true,
  actorIp: true,
  actorUserAgent: true,
  status: true,
  expiresAt: true,
  startedAt: true,
  endedAt: true,
  createdAt: true,
  updatedAt: true,
  accessMethod: true,
  reason: true,
  gatewayId: true,
  resourceName: true,
  folderName: true,
  selectedHost: true
}).extend({
  folderId: z.string().nullable().optional(),
  gatewayName: z.string().nullable().optional(),
  gatewayIdentityId: z.string().nullable().optional()
});

export const registerPamSessionRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "listPamSessions",
      description: "List PAM sessions for a project",
      tags: [ApiDocsTags.PamSessions],
      querystring: z.object({
        offset: z.coerce.number().min(0).default(0).optional().describe("The offset to start from for pagination"),
        limit: z.coerce
          .number()
          .min(1)
          .max(100)
          .default(20)
          .optional()
          .describe("The number of records to return for pagination"),
        search: z
          .string()
          .trim()
          .optional()
          .describe("Search by account name, actor name, actor email, or folder name"),
        status: z.nativeEnum(PamSessionStatus).optional().describe("Filter by session status")
      }),
      response: {
        200: z.object({ sessions: SanitizedSessionSchema.array(), totalCount: z.number() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { sessions, totalCount } = await server.services.pamSession.listSessions(
        req.internalPamProjectId,
        req.actor,
        { offset: req.query.offset, limit: req.query.limit, search: req.query.search, status: req.query.status }
      );
      return { sessions, totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/:sessionId",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getPamSession",
      description: "Get a PAM session by ID",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({
        sessionId: z.string().uuid().describe("The ID of the session")
      }),
      response: {
        200: z.object({ session: SanitizedSessionSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const session = await server.services.pamSession.getSessionById(
        req.params.sessionId,
        req.internalPamProjectId,
        req.actor
      );
      if (!session) {
        throw new NotFoundError({ message: "Session not found" });
      }
      return { session };
    }
  });

  server.route({
    method: "GET",
    url: "/:sessionId/credentials",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getPamSessionCredentials",
      description: "Get connection credentials for a PAM session",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({
        sessionId: z.string().uuid().describe("The ID of the session")
      }),
      response: {
        200: z.object({
          credentials: z.record(z.unknown()),
          recording: z
            .object({
              sessionKey: z.string(),
              uploadToken: z.string(),
              storageBackend: z.nativeEnum(PamRecordingStorageBackend),
              projectId: z.string(),
              sessionId: z.string()
            })
            .nullable(),
          policyRules: PamPolicyRulesSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await server.services.pamSession.getSessionCredentials(
        req.params.sessionId,
        req.actor.id,
        req.actor.orgId
      );

      if (result.sessionStarted) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId: result.projectId,
          event: {
            type: EventType.PAM_SESSION_START,
            metadata: {
              sessionId: req.params.sessionId,
              accountId: result.accountId ?? undefined,
              accountName: result.accountName
            }
          }
        });

        void server.services.telemetry
          .sendPostHogEvents({
            event: PostHogEventTypes.PamSessionStarted,
            distinctId: result.actorDistinctId || getTelemetryDistinctId(req),
            organizationId: req.actor.orgId,
            properties: {
              accountType: result.accountType,
              orgId: req.actor.orgId
            }
          })
          .catch(() => {});
      }

      return {
        credentials: result.credentials,
        recording: result.recording,
        policyRules: result.policyRules ?? null
      };
    }
  });

  server.route({
    method: "POST",
    url: "/:sessionId/end",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "endPamSession",
      description: "End a PAM session",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({
        sessionId: z.string().uuid().describe("The ID of the session")
      }),
      response: {
        200: z.object({ message: z.string() })
      }
    },
    onRequest: verifyAuth([AuthMode.GATEWAY_ACCESS_TOKEN, AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { projectId, accountId, accountName, alreadyEnded } =
        req.auth.authMode === AuthMode.GATEWAY_ACCESS_TOKEN
          ? await server.services.pamSession.endSessionFromGateway(req.params.sessionId, req.actor.id, req.actor.orgId)
          : await server.services.pamSession.endOwnSession(req.params.sessionId, req.actor);

      if (!alreadyEnded) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.PAM_SESSION_END,
            metadata: {
              sessionId: req.params.sessionId,
              accountId: accountId ?? undefined,
              accountName
            }
          }
        });
      }

      return { message: "Session ended" };
    }
  });

  server.route({
    method: "POST",
    url: "/:sessionId/terminate",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "terminatePamSession",
      description: "Terminate an active PAM session",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({
        sessionId: z.string().uuid().describe("The ID of the session")
      }),
      response: {
        200: z.object({ session: SanitizedSessionSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { session, projectId, accountName } = await server.services.pamSession.terminateSession(
        req.params.sessionId,
        req.internalPamProjectId,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.PAM_SESSION_TERMINATE,
          metadata: {
            sessionId: req.params.sessionId,
            accountId: session.accountId ?? undefined,
            accountName
          }
        }
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.PamSessionTerminated,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: {
            accountType: session.accountType,
            orgId: req.actor.orgId
          }
        })
        .catch(() => {});

      return { session };
    }
  });
};

export const registerPamWebAccessRouter = async (
  server: FastifyZodProvider,
  { sessionService, oneTimeTokenService }: Pick<UserAccountsModule, "sessionService" | "oneTimeTokenService">
) => {
  server.route({
    method: "POST",
    url: "/access",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "pamAccountAccess",
      description: "Access a PAM account by path and obtain gateway connection details",
      tags: [ApiDocsTags.PamSessions],
      body: z.object({
        path: z.string().trim().min(3).max(1024).describe("Account path in the format 'folderName/accountName'"),
        reason: auditSafeText(z.string().trim().max(1000), { allowMultiline: true })
          .optional()
          .describe("Optional reason for the session"),
        duration: z
          .string()
          .trim()
          .max(32)
          .optional()
          .describe("Session duration (e.g. '1h', '30m'). Capped at the account's max session duration."),
        mfaSessionId: z.string().max(64).optional().describe("MFA session ID from a completed MFA verification"),
        deviceVerificationId: z
          .string()
          .uuid()
          .optional()
          .describe(
            "A passed device check from POST /api/v1/pam/device-verifications. Required when the account's template requires device posture, or the access was approved for one device."
          ),
        accessMethod: z
          .nativeEnum(PamAccessMethod)
          .optional()
          .default(PamAccessMethod.Cli)
          .describe("Access method (cli or web)"),
        targetHost: z
          .string()
          .trim()
          .max(255)
          .regex(hostPattern, "Must be a valid hostname or IP address")
          .optional()
          .describe("Target host to connect to, for accounts that allow multiple hosts")
      }),
      response: {
        200: z.object({
          sessionId: z.string().describe("The ID of the created session"),
          accountType: z.nativeEnum(PamAccountType).describe("The account type"),
          metadata: z.record(z.string()).optional().describe("Account-type-specific metadata (e.g., username)"),
          gatewayId: z.string().optional().describe("The ID of the gateway the connection details are for"),
          relayHost: z.string().optional().describe("The relay host to connect to"),
          directAddress: z.string().optional().describe("The gateway address for a direct connection"),
          relayClientCertificate: z.string().optional().describe("Client certificate for the relay connection"),
          relayClientPrivateKey: z.string().optional().describe("Client private key for the relay connection"),
          relayServerCertificateChain: z
            .string()
            .optional()
            .describe("Server certificate chain for the relay connection"),
          gatewayClientCertificate: z.string().optional().describe("Client certificate for the gateway connection"),
          gatewayClientPrivateKey: z.string().optional().describe("Client private key for the gateway connection"),
          gatewayServerCertificateChain: z
            .string()
            .optional()
            .describe("Server certificate chain for the gateway connection"),
          sessionDurationMs: z
            .number()
            .describe(
              "How long the session lasts, in milliseconds. It can be shorter than the requested duration: the account's max session duration and the time left on an access grant cap it."
            )
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      let actorEmail = "";
      let actorName = "";
      if (isUserSessionAuth(req.auth)) {
        actorEmail = req.auth.user.email ?? "";
        actorName = `${req.auth.user.firstName ?? ""} ${req.auth.user.lastName ?? ""}`.trim();
      } else if (req.auth.authMode === AuthMode.IDENTITY_ACCESS_TOKEN) {
        actorName = req.auth.identityName;
      } else {
        throw new BadRequestError({ message: "Account access requires user or machine identity authentication" });
      }

      const result = await server.services.pamSession.access({
        path: req.body.path,
        projectId: req.internalPamProjectId,
        actor: req.actor,
        actorEmail,
        actorName,
        actorIp: req.realIp ?? "",
        actorUserAgent: req.headers["user-agent"] ?? "",
        reason: req.body.reason,
        duration: req.body.duration,
        mfaSessionId: req.body.mfaSessionId,
        tokenVersionId: isUserSessionAuth(req.auth) ? req.auth.tokenVersionId : undefined,
        accessMethod: req.body.accessMethod === "web" ? PamAccessMethod.Web : PamAccessMethod.Cli,
        targetHost: req.body.targetHost,
        deviceVerificationId: req.body.deviceVerificationId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: req.internalPamProjectId,
        event: {
          type: EventType.PAM_ACCOUNT_ACCESS,
          metadata: {
            accountId: result.accountId,
            resourceName: result.accountName,
            accountName: result.accountName,
            reason: req.body.reason
          }
        }
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.PamAccountAccessed,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: {
            accountType: result.accountType,
            orgId: req.actor.orgId,
            duration: result.sessionDurationMs,
            accessMethod: result.accessMethod
          }
        })
        .catch(() => {});

      return {
        sessionId: result.sessionId,
        accountType: result.accountType,
        metadata: result.metadata,
        gatewayId: result.gatewayId,
        relayHost: result.relayHost,
        directAddress: result.directAddress,
        relayClientCertificate: result.relayClientCertificate,
        relayClientPrivateKey: result.relayClientPrivateKey,
        relayServerCertificateChain: result.relayServerCertificateChain,
        gatewayClientCertificate: result.gatewayClientCertificate,
        gatewayClientPrivateKey: result.gatewayClientPrivateKey,
        gatewayServerCertificateChain: result.gatewayServerCertificateChain,
        sessionDurationMs: result.sessionDurationMs
      };
    }
  });

  server.route({
    method: "POST",
    url: "/:accountId/web-access-ticket",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "pamSessionWebAccessTicket",
      description: "Create a web access ticket for a PAM account",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({
        accountId: z.string().uuid().describe("The ID of the account")
      }),
      body: z.object({
        reason: auditSafeText(z.string().trim().max(1000), { allowMultiline: true })
          .optional()
          .describe("Optional reason for the session"),
        mfaSessionId: z.string().max(64).optional().describe("MFA session ID from a completed MFA verification"),
        deviceVerificationId: z
          .string()
          .uuid()
          .optional()
          .describe(
            "A passed device check from POST /api/v1/pam/device-verifications. Required when the account's template requires device posture, or the access was approved for one device."
          ),
        selectedHost: z
          .string()
          .trim()
          .max(255)
          .regex(hostPattern, "Must be a valid hostname or IP address")
          .optional()
          .describe("Target host to connect to, for accounts that allow multiple hosts")
      }),
      response: {
        200: z.object({ ticket: z.string() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      if (!isUserSessionAuth(req.auth)) {
        throw new BadRequestError({ message: "Web access requires user authentication" });
      }

      const { ticket } = await server.services.pamWebAccess.issueWebSocketTicket({
        accountId: req.params.accountId,
        projectId: req.internalPamProjectId,
        orgId: req.actor.orgId,
        actor: req.actor,
        actorEmail: req.auth.user.email ?? "",
        actorName: `${req.auth.user.firstName ?? ""} ${req.auth.user.lastName ?? ""}`.trim(),
        tokenVersionId: req.auth.tokenVersionId,
        accessVersion: req.auth.token.accessVersion,
        auditLogInfo: req.auditLogInfo,
        reason: req.body.reason,
        mfaSessionId: req.body.mfaSessionId,
        selectedHost: req.body.selectedHost,
        deviceVerificationId: req.body.deviceVerificationId
      });

      return { ticket };
    }
  });

  server.route({
    method: "GET",
    url: "/:accountId/web-access",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "pamSessionWebAccess",
      description: "WebSocket endpoint for web-based access to a PAM account",
      tags: [ApiDocsTags.PamSessions],
      params: z.object({
        accountId: z.string().uuid().describe("The ID of the account")
      }),
      querystring: z.object({
        ticket: z.string().describe("WebSocket authentication ticket")
      }),
      response: {
        200: z.object({ message: z.string() })
      }
    },
    wsHandler: async (connection: WebSocket, req) => {
      const PRE_AUTH_MAX_MESSAGES = 10;
      const PRE_AUTH_MAX_BYTES = 64 * 1024;
      let preAuthBytes = 0;

      const preAuthMessages: { data: Buffer; isBinary: boolean }[] = [];
      const preAuthHandler = (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        let buf: Buffer;
        if (Buffer.isBuffer(raw)) {
          buf = raw;
        } else if (Array.isArray(raw)) {
          buf = Buffer.concat(raw);
        } else {
          buf = Buffer.from(raw);
        }

        preAuthBytes += buf.byteLength;
        if (preAuthMessages.length >= PRE_AUTH_MAX_MESSAGES || preAuthBytes > PRE_AUTH_MAX_BYTES) {
          connection.off("message", preAuthHandler);
          connection.close(4008, "Pre-auth buffer exceeded");
          return;
        }

        preAuthMessages.push({ data: buf, isBinary });
      };
      connection.on("message", preAuthHandler);

      try {
        const ticketValue = req.query.ticket;
        const separatorIndex = ticketValue.indexOf(":");
        if (separatorIndex === -1) {
          connection.off("message", preAuthHandler);
          connection.close(4001, "Invalid or expired ticket");
          return;
        }

        const userId = ticketValue.slice(0, separatorIndex);
        const tokenCode = ticketValue.slice(separatorIndex + 1);

        const tokenRecord = await oneTimeTokenService.consume({
          type: TokenType.TOKEN_PAM_WS_TICKET,
          userId,
          code: tokenCode
        });

        if (!tokenRecord?.payload) {
          connection.off("message", preAuthHandler);
          connection.close(4001, "Invalid or expired ticket");
          return;
        }

        const payload = z
          .object({
            accountId: z.string().uuid(),
            projectId: z.string().uuid(),
            orgId: z.string().uuid(),
            accountName: z.string(),
            accountType: z.string(),
            actorEmail: z.string(),
            actorName: z.string(),
            tokenVersionId: z.string().uuid().optional(),
            accessVersion: z.number().optional(),
            reason: z.string().nullable().optional(),
            maxSessionDurationMs: z.number().optional(),
            selectedHost: z.string().nullable().optional(),
            grantId: z.string().uuid().nullable().optional(),
            aiAccess: z.nativeEnum(OrgAiAccess).optional(),
            aiConnectionId: z.string().uuid().optional(),
            auditLogInfo: z.object({
              ipAddress: z.string().optional(),
              userAgent: z.string().optional(),
              userAgentType: z.nativeEnum(UserAgentType).optional(),
              actor: z.object({
                type: z.nativeEnum(ActorType),
                metadata: z.record(z.unknown())
              })
            })
          })
          .parse(JSON.parse(tokenRecord.payload));

        if (payload.accountId !== req.params.accountId) {
          connection.off("message", preAuthHandler);
          connection.close(4001, "Invalid or expired ticket");
          return;
        }

        if (payload.tokenVersionId && payload.accessVersion !== undefined) {
          await sessionService.assertSessionFresh({
            userId,
            tokenVersionId: payload.tokenVersionId,
            accessVersion: payload.accessVersion,
            readFrom: ReadFrom.Primary
          });
        }

        await server.services.pamWebAccess.handleWebSocketConnection({
          socket: connection,
          accountId: payload.accountId,
          projectId: payload.projectId,
          orgId: payload.orgId,
          accountName: payload.accountName,
          actorEmail: payload.actorEmail,
          actorName: payload.actorName,
          auditLogInfo: payload.auditLogInfo as Parameters<
            typeof server.services.pamWebAccess.handleWebSocketConnection
          >[0]["auditLogInfo"],
          userId,
          actorIp: req.realIp ?? "",
          actorUserAgent: req.headers["user-agent"] ?? "",
          reason: payload.reason,
          maxSessionDurationMs: payload.maxSessionDurationMs,
          selectedHost: payload.selectedHost,
          grantId: payload.grantId,
          aiAccess: payload.aiAccess,
          aiConnectionId: payload.aiConnectionId,
          preAuthMessages,
          preAuthHandler
        });
      } catch (err) {
        connection.off("message", preAuthHandler);
        connection.close(4001, "Invalid or expired ticket");
      }
    },
    handler: async () => {
      return { message: "WebSocket upgrade required" };
    }
  });
};
