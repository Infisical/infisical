import net from "node:net";

import type WebSocket from "ws";

import { PamResourcePermissionActions, TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { OrgAiAccess, TAiService } from "@app/domains/platform/ai/ce/module";
import {
  GatewayProxyProtocol,
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService,
  TGatewayV2ConnectionDetails
} from "@app/domains/platform/gateway/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  TMfaFactorService,
  TMfaSessionService,
  TOneTimeTokenService,
  TokenType
} from "@app/domains/platform/user-accounts/ce/module";
import { AuditLogInfo, EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import {
  assertGatewaySupportsRecording,
  combineGatewayOptions,
  recordingGatewayOptions
} from "@app/ee/services/pam-session-recording/pam-recording-backends";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";
import { enforceMfa } from "@app/ee/services/pam/pam-mfa";
import {
  assertGatewayEnforcesResultPolicies,
  resolveAccessControls,
  resolveMaxRowsReturned,
  resultPolicyGatewayOptions
} from "@app/ee/services/pam/pam-policies";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TEventBusService } from "../event-bus/event-bus-service";
import { TPamAccessRequestServiceFactory } from "../pam-access-request/pam-access-request-service";
import { TPamAccountDALFactory } from "../pam-account/pam-account-dal";
import {
  extractGatewayTarget,
  getAccountAccessibilityIssues,
  PamAccountAccessibilityIssue,
  resolveSelectedHost,
  webAccessUnavailableReason
} from "../pam-account/pam-account-schemas";
import { TPamDevicePostureServiceFactory } from "../pam-device-posture/pam-device-posture-service";
import { TPamSessionEventChunkDALFactory } from "../pam-session-recording/pam-recording-chunk-dal";
import { assertPostgresRecordingQuota } from "../pam-session-recording/pam-recording-quota-fns";
import { assertUserStillActiveInOrg } from "../pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "../pam-session/pam-session-dal";
import { reportPamSessionEnded } from "../pam-session/pam-session-fns";
import {
  PAM_CANCELLATION_FLUSH_TIMEOUT_MS,
  PamAccessMethod,
  PamSessionEndReason,
  PamSessionStatus
} from "../pam/pam-enums";
import { checkAccountAccess } from "../pam/pam-permission";
import { handleGatewayWebAccessSession } from "./pam-gateway-session-handler";
import { gatewayRunsWebAccess, SESSION_HANDLERS } from "./pam-session-handlers";
import { createSessionTerminationRegistry } from "./pam-web-access-fns";
import {
  DEFAULT_WEB_SESSION_DURATION_MS,
  AiGenerationLimit,
  MAX_AI_GENERATIONS_PER_ORG_PER_MINUTE,
  MAX_AI_GENERATIONS_PER_USER_PER_MINUTE,
  MAX_WEB_SESSIONS_PER_USER,
  SessionEndReason,
  TEarlyBufferedMsg,
  TerminalServerMessageType,
  TIssueWebSocketTicketDTO,
  TSessionContext,
  TSessionHandlerResult,
  TWebSocketServerMessage,
  WebSocketServerMessageSchema,
  WS_IDLE_TIMEOUT_MS,
  WS_PING_INTERVAL_MS
} from "./pam-web-access-types";

type TPamWebAccessServiceFactoryDep = {
  pamDevicePostureService: Pick<TPamDevicePostureServiceFactory, "enforce" | "findActiveGrant">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "findByIdWithDetails">;
  pamAccessRequestService: Pick<TPamAccessRequestServiceFactory, "checkGrant">;
  pamPermissionService: TPamPermissionService;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  oneTimeTokenService: Pick<TOneTimeTokenService, "issue">;
  pamSessionDAL: Pick<
    TPamSessionDALFactory,
    | "create"
    | "endSessionById"
    | "activateSession"
    | "countActiveWebSessions"
    | "endExpiredWebSessions"
    | "isSessionTerminated"
    | "updateById"
    | "transaction"
    | "countLivePostgresRecordingInOrgTree"
  >;
  membershipDAL: Pick<TMembershipDALFactory, "lockOrgMembershipForUser">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy" | "openProxy">;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId" | "runWithPoolFailover">;
  gatewayAttachService: Pick<TGatewayAttachService, "assertGatewayBindingInOrg">;
  kmsDataKeyService: TKmsDataKeyService;
  userDAL: Pick<TUserDALFactory, "findById">;
  mfaFactorService: Pick<TMfaFactorService, "getEnrolledMethods">;
  mfaSessionService: Pick<
    TMfaSessionService,
    "createMfaSession" | "getMfaSession" | "deleteMfaSession" | "sendStepUpMfaCode"
  >;
  orgDAL: Pick<
    TOrgDALFactory,
    "findById" | "findRootOrgDetails" | "lockActorsForOrgAccess" | "findActorsWithActiveOrgAccess"
  >;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  licenseService: Pick<TLicenseService, "getPlan">;
  keyStore: Pick<
    TKeyStoreFactory,
    "getItem" | "setItemWithExpiry" | "incrementByIfUnderLimitWithFixedExpiry" | "incrementBy"
  >;
  pamSessionEventChunkDAL: Pick<TPamSessionEventChunkDALFactory, "sumPostgresBytesInOrgTree">;
  eventBusService: Pick<TEventBusService, "subscribe">;
  aiService: Pick<TAiService, "generateStructuredOutputForOrg" | "getOrgAiModel" | "getOrgAiAccess">;
};

export type TPamWebAccessServiceFactory = ReturnType<typeof pamWebAccessServiceFactory>;

type THandleWebSocketConnectionDTO = {
  socket: WebSocket;
  accountId: string;
  projectId: string;
  orgId: string;
  accountName: string;
  auditLogInfo: AuditLogInfo;
  userId: string;
  actorEmail: string;
  actorName: string;
  actorIp: string;
  actorUserAgent: string;
  reason: string | null | undefined;
  maxSessionDurationMs?: number;
  selectedHost?: string | null;
  grantId?: string | null;
  aiAccess?: OrgAiAccess;
  aiConnectionId?: string;
  preAuthMessages: TEarlyBufferedMsg[];
  preAuthHandler: (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void;
};

export const pamWebAccessServiceFactory = ({
  pamAccountDAL,
  pamAccessRequestService,
  pamDevicePostureService,
  pamPermissionService,
  auditLogService,
  oneTimeTokenService,
  pamSessionDAL,
  gatewayConnectionService,
  gatewayReadService,
  gatewayRoutingService,
  gatewayAttachService,
  kmsDataKeyService,
  userDAL,
  mfaSessionService,
  mfaFactorService,
  orgDAL,
  membershipDAL,
  telemetryService,
  licenseService,
  keyStore,
  pamSessionEventChunkDAL,
  eventBusService,
  aiService
}: TPamWebAccessServiceFactoryDep) => {
  const terminations = createSessionTerminationRegistry(eventBusService);

  const decrypt = async (projectId: string, blob: Buffer): Promise<Record<string, unknown>> => {
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    return JSON.parse(decryptor({ cipherTextBlob: blob }).toString("utf-8")) as Record<string, unknown>;
  };

  const reserveAiGeneration = async (userId: string, orgId: string): Promise<AiGenerationLimit | null> => {
    const userKey = KeyStorePrefixes.PamAiGenerationsByUser(userId);
    try {
      const userCount = await keyStore.incrementByIfUnderLimitWithFixedExpiry(
        userKey,
        1,
        MAX_AI_GENERATIONS_PER_USER_PER_MINUTE,
        60
      );
      if (userCount === -1) return AiGenerationLimit.User;
      const orgCount = await keyStore.incrementByIfUnderLimitWithFixedExpiry(
        KeyStorePrefixes.PamAiGenerationsByOrg(orgId),
        1,
        MAX_AI_GENERATIONS_PER_ORG_PER_MINUTE,
        60
      );
      if (orgCount === -1) {
        await keyStore.incrementBy(userKey, -1);
        return AiGenerationLimit.Org;
      }
    } catch (err) {
      logger.warn(err, `Failed to count AI generations [userId=${userId}] [orgId=${orgId}]`);
    }
    return null;
  };

  const sendMessage = (socket: WebSocket, message: TWebSocketServerMessage): void => {
    try {
      if (socket.readyState === socket.OPEN) {
        const parsed = WebSocketServerMessageSchema.parse(message);
        socket.send(JSON.stringify(parsed));
      }
    } catch (err) {
      logger.error(err, "Failed to send WebSocket message");
    }
  };

  const sendSessionEndAndClose = (socket: WebSocket, reason: SessionEndReason): void => {
    try {
      if (socket.readyState === socket.OPEN) {
        const parsed = WebSocketServerMessageSchema.parse({ type: TerminalServerMessageType.SessionEnd, reason });
        socket.send(JSON.stringify(parsed), () => {
          socket.close();
        });
        return;
      }
    } catch (err) {
      logger.error(err, "Failed to send session end message");
    }
    socket.close();
  };

  const enforceRecordingConfig = (account: Parameters<typeof getAccountAccessibilityIssues>[0]) => {
    const issues = getAccountAccessibilityIssues(account);
    if (issues.includes(PamAccountAccessibilityIssue.NoRecordingConfig)) {
      throw new BadRequestError({
        message: "S3 recording must be configured before launching this account"
      });
    }
  };

  const issueWebSocketTicket = async ({
    accountId,
    projectId,
    orgId,
    actor,
    actorEmail,
    actorName,
    tokenVersionId,
    accessVersion,
    auditLogInfo,
    reason,
    mfaSessionId,
    selectedHost,
    deviceVerificationId
  }: TIssueWebSocketTicketDTO) => {
    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }

    if (!SESSION_HANDLERS[account.accountType as PamAccountType]) {
      throw new BadRequestError({ message: "Web access is not supported for this account type" });
    }

    const policy = resolveAccessControls(account.templatePolicies);
    const { requiresApproval } = policy;

    // Approval is a layer on top of standing access: gated accounts require LaunchSessions AND an
    // approved grant, so losing LaunchSessions blocks launch even while a grant is still active.
    await checkAccountAccess(
      pamPermissionService,
      accountId,
      account.folderId,
      projectId,
      PamResourcePermissionActions.LaunchSessions,
      actor
    );

    let grantRemainingMs: number | null = null;
    if (requiresApproval) {
      const grant = await pamAccessRequestService.checkGrant({
        // Web access is JWT-only, so the actor is always a user
        actorId: actor.principal.id,
        actor: ActorType.USER,
        accountId,
        accountFolderId: account.folderId,
        projectId
      });
      if (!grant) {
        throw new ForbiddenRequestError({ name: "PAM_APPROVAL_REQUIRED", message: "Access request required" });
      }
      // A null expiresAt means a never-expiring grant per the checkGrant contract
      if (grant.expiresAt) {
        grantRemainingMs = new Date(grant.expiresAt).getTime() - Date.now();
        if (grantRemainingMs <= 0) {
          throw new ForbiddenRequestError({ name: "PAM_GRANT_EXPIRED", message: "Your approved access has expired" });
        }
      }
    }

    const launchAccessRemainingMs = await pamPermissionService.getLaunchAccessRemainingMs({
      actor: Actor.fromPrincipal(actor.principal),
      projectId,
      account
    });
    if (launchAccessRemainingMs !== null && launchAccessRemainingMs <= 0) {
      throw new ForbiddenRequestError({ message: "Your access to this account is no longer active" });
    }

    enforceRecordingConfig(account);
    await assertPostgresRecordingQuota(
      { licenseService, pamSessionEventChunkDAL, pamSessionDAL, keyStore },
      account,
      actor.org
    );

    const directGatewayId = account.gatewayId ?? account.templateGatewayId;
    if (directGatewayId) {
      await assertGatewayEnforcesResultPolicies(gatewayReadService, directGatewayId, account);
      await assertGatewaySupportsRecording(gatewayReadService, directGatewayId, account);
    }

    const connectionDetails = await decrypt(projectId, account.encryptedConnectionDetails);

    const webAccessBlocked = webAccessUnavailableReason(account.accountType as PamAccountType, connectionDetails);
    if (webAccessBlocked) {
      throw new BadRequestError({ message: webAccessBlocked });
    }

    const resolvedHost = resolveSelectedHost(account.accountType as PamAccountType, connectionDetails, selectedHost);

    const trimmedReason = reason?.trim() || null;

    if (policy.requireReason && !trimmedReason) {
      throw new BadRequestError({
        name: "PAM_REASON_REQUIRED",
        message: "A reason is required to access this account"
      });
    }

    const { grant: deviceGrant } = await pamDevicePostureService.enforce({ account, deviceVerificationId, actor });
    if (deviceGrant) {
      grantRemainingMs = deviceGrant.expiresAt ? new Date(deviceGrant.expiresAt).getTime() - Date.now() : null;
    }

    if (policy.requireMfa) {
      await enforceMfa(
        { mfaSessionService, orgDAL, userDAL, mfaFactorService },
        {
          userId: actor.principal.id,
          orgId: actor.org.id,
          actorEmail,
          accountId: account.id,
          mfaSessionId,
          tokenVersionId
        }
      );
    }

    let maxSessionDurationMs = policy.maxSessionDurationSeconds
      ? policy.maxSessionDurationSeconds * 1000
      : DEFAULT_WEB_SESSION_DURATION_MS;
    if (grantRemainingMs !== null) {
      maxSessionDurationMs = Math.min(maxSessionDurationMs, grantRemainingMs);
    }
    if (launchAccessRemainingMs !== null) {
      maxSessionDurationMs = Math.min(maxSessionDurationMs, launchAccessRemainingMs);
    }

    await pamSessionDAL.endExpiredWebSessions(actor.principal.id, projectId);
    const activeCount = await pamSessionDAL.countActiveWebSessions(actor.principal.id, projectId);
    if (activeCount >= MAX_WEB_SESSIONS_PER_USER) {
      throw new BadRequestError({
        message: `You have reached the maximum of ${MAX_WEB_SESSIONS_PER_USER} active web access sessions. Close an existing session and try again.`
      });
    }

    const { access: aiAccess, connectionId: aiConnectionId } = SESSION_HANDLERS[account.accountType as PamAccountType]
      ?.hasAiQueryAssist
      ? await aiService.getOrgAiAccess(actor).catch((err) => {
          logger.warn(err, `Failed to check AI model access [accountId=${accountId}]`);
          return { access: OrgAiAccess.NoModel, connectionId: undefined };
        })
      : { access: OrgAiAccess.NoModel, connectionId: undefined };

    const token = await oneTimeTokenService.issue({
      type: TokenType.TOKEN_PAM_WS_TICKET,
      userId: actor.principal.id,
      payload: JSON.stringify({
        accountId,
        projectId,
        orgId,
        accountName: account.name,
        accountType: account.accountType,
        actorEmail,
        actorName,
        tokenVersionId,
        accessVersion,
        auditLogInfo,
        reason: trimmedReason,
        maxSessionDurationMs,
        selectedHost: resolvedHost,
        grantId: deviceGrant?.id ?? null,
        aiAccess,
        aiConnectionId
      })
    });

    await auditLogService.createAuditLog({
      ...auditLogInfo,
      orgId,
      projectId,
      event: {
        type: EventType.PAM_WEB_ACCESS_SESSION_TICKET_CREATED,
        metadata: {
          accountId,
          resourceName: account.name,
          accountName: account.name
        }
      }
    });

    return { ticket: `${actor.principal.id}:${token}` };
  };

  const handleWebSocketConnection = async ({
    socket,
    accountId,
    projectId,
    orgId,
    accountName,
    auditLogInfo,
    userId,
    actorEmail,
    actorName,
    actorIp,
    actorUserAgent,
    reason: accessReason,
    maxSessionDurationMs: policyDurationMs,
    selectedHost,
    grantId,
    aiAccess,
    aiConnectionId,
    preAuthMessages,
    preAuthHandler
  }: THandleWebSocketConnectionDTO): Promise<void> => {
    const earlyMessages: TEarlyBufferedMsg[] = preAuthMessages;
    const releaseEarlyBuffer = () => {
      socket.off("message", preAuthHandler);
    };

    let session: { id: string; accountId?: string | null } | null = null;
    let cleanedUp = false;
    let unregisterTermination: (() => void) | null = null;
    let handlerResult: TSessionHandlerResult | null = null;
    let proxyServer: { port: number; cleanup: () => Promise<void> } | null = null;
    let sessionGatewayDetails: TGatewayV2ConnectionDetails | null = null;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    let pingInterval: ReturnType<typeof setInterval> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = async () => {
      unregisterTermination?.();
      unregisterTermination = null;
      if (expiryTimer) {
        clearTimeout(expiryTimer);
        expiryTimer = null;
      }
      if (pingInterval) {
        clearInterval(pingInterval);
        pingInterval = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }

      if (handlerResult) {
        try {
          await handlerResult.cleanup();
        } catch (err) {
          logger.debug(err, "Error in handler cleanup");
        } finally {
          handlerResult = null;
        }
      }

      if (proxyServer) {
        try {
          await proxyServer.cleanup();
        } catch (err) {
          logger.debug(err, "Error closing relay server");
        } finally {
          proxyServer = null;
        }
      }

      if (session) {
        const sessionId = session.id;
        try {
          const updated = await pamSessionDAL.endSessionById(sessionId);
          if (updated) {
            await auditLogService.createAuditLog({
              ...auditLogInfo,
              orgId,
              projectId,
              event: {
                type: EventType.PAM_SESSION_END,
                metadata: { sessionId, accountId: session.accountId ?? undefined, accountName }
              }
            });

            void reportPamSessionEnded({
              session: updated,
              orgId,
              endReason: PamSessionEndReason.Completed,
              telemetryService,
              userDAL
            });
          }
        } catch (err) {
          logger.error(err, `Failed to end session in DB [sessionId=${sessionId}]`);
        } finally {
          session = null;
        }
      }

      if (sessionGatewayDetails) {
        const details = sessionGatewayDetails;
        sessionGatewayDetails = null;
        void (async () => {
          try {
            await gatewayConnectionService.withProxy(
              (port) =>
                new Promise<void>((resolve, reject) => {
                  // The ALPN signal is the connection itself, so the tunnel must outlive the forward.
                  const cancelSocket = net.connect(port, "127.0.0.1", () => {
                    cancelSocket.end();
                  });
                  cancelSocket.setTimeout(PAM_CANCELLATION_FLUSH_TIMEOUT_MS, () => {
                    cancelSocket.destroy();
                    resolve();
                  });
                  cancelSocket.on("close", () => resolve());
                  cancelSocket.on("error", reject);
                }),
              { ...details, protocol: GatewayProxyProtocol.PamSessionCancellation }
            );
          } catch (err) {
            logger.debug(err, "Session cancellation signal failed (best-effort)");
          }
        })();
      }

      cleanedUp = true;
    };

    try {
      const account = await pamAccountDAL.findByIdWithDetails(accountId);
      if (!account || account.projectId !== projectId) {
        throw new BadRequestError({ message: "Invalid account or project" });
      }

      const handlerEntry = SESSION_HANDLERS[account.accountType as PamAccountType];
      if (!handlerEntry) {
        throw new BadRequestError({ message: "Web access is not supported for this account type" });
      }

      enforceRecordingConfig(account);

      // The single-use ticket outlives its issuance check by up to 30s, so a grant revoked in the
      // meantime must be caught here; the revoke-time session sweep can't see sessions that don't
      // exist yet.
      const { requiresApproval } = resolveAccessControls(account.templatePolicies);
      let sessionDurationCapMs = policyDurationMs || DEFAULT_WEB_SESSION_DURATION_MS;
      if (requiresApproval) {
        const grant = await pamAccessRequestService.checkGrant({
          actorId: userId,
          actor: ActorType.USER,
          accountId,
          accountFolderId: account.folderId,
          projectId
        });
        if (!grant) {
          sendMessage(socket, {
            type: TerminalServerMessageType.Output,
            data: `${SessionEndReason.ApprovalRevoked}\n`
          });
          sendSessionEndAndClose(socket, SessionEndReason.ApprovalRevoked);
          return;
        }
        // The ticket names the grant that authorized it, so a revoked grant can't fall back to another device's
        let approvedUntil = grant.expiresAt ? new Date(grant.expiresAt) : null;
        if (grantId && account.projectId) {
          const authorizingGrant = await pamDevicePostureService.findActiveGrant({
            account: { id: account.id, projectId: account.projectId, folderId: account.folderId },
            userId,
            grantId
          });
          if (!authorizingGrant) {
            sendMessage(socket, {
              type: TerminalServerMessageType.Output,
              data: `${SessionEndReason.ApprovalRevoked}\n`
            });
            sendSessionEndAndClose(socket, SessionEndReason.ApprovalRevoked);
            return;
          }
          approvedUntil = authorizingGrant.expiresAt ? new Date(authorizingGrant.expiresAt) : null;
        }
        if (approvedUntil) {
          const grantRemainingMs = approvedUntil.getTime() - Date.now();
          if (grantRemainingMs <= 0) {
            sendMessage(socket, {
              type: TerminalServerMessageType.Output,
              data: `${SessionEndReason.ApprovalRevoked}\n`
            });
            sendSessionEndAndClose(socket, SessionEndReason.ApprovalRevoked);
            return;
          }
          sessionDurationCapMs = Math.min(sessionDurationCapMs, grantRemainingMs);
        }
      }

      const launchAccessRemainingMs = await pamPermissionService.getLaunchAccessRemainingMs({
        actor: Actor.user(userId),
        projectId,
        account
      });
      if (launchAccessRemainingMs !== null) {
        if (launchAccessRemainingMs <= 0) {
          sendMessage(socket, {
            type: TerminalServerMessageType.Output,
            data: `${SessionEndReason.AccessRevoked}\n`
          });
          sendSessionEndAndClose(socket, SessionEndReason.AccessRevoked);
          return;
        }
        sessionDurationCapMs = Math.min(sessionDurationCapMs, launchAccessRemainingMs);
      }

      await gatewayAttachService.assertGatewayBindingInOrg({
        gatewayId: account.gatewayId ?? account.templateGatewayId,
        gatewayPoolId: account.gatewayPoolId ?? account.templateGatewayPoolId,
        orgId
      });
      const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
        gatewayId: account.gatewayId ?? account.templateGatewayId,
        gatewayPoolId: account.gatewayPoolId ?? account.templateGatewayPoolId,
        ...combineGatewayOptions(resultPolicyGatewayOptions(account), recordingGatewayOptions(account))
      });
      if (!effectiveGatewayId) {
        throw new BadRequestError({ message: "Gateway not configured for this account" });
      }

      await pamSessionDAL.endExpiredWebSessions(userId, projectId);
      const activeCount = await pamSessionDAL.countActiveWebSessions(userId, projectId);
      if (activeCount >= MAX_WEB_SESSIONS_PER_USER) {
        sendMessage(socket, {
          type: TerminalServerMessageType.Output,
          data: `${SessionEndReason.SessionLimitReached}\n`
        });
        sendSessionEndAndClose(socket, SessionEndReason.SessionLimitReached);
        return;
      }

      const rawConnectionDetails = await decrypt(projectId, account.encryptedConnectionDetails);
      // Re-checked here: the account can lose its HTTP port between ticket issue and connect.
      const webAccessBlocked = webAccessUnavailableReason(account.accountType as PamAccountType, rawConnectionDetails);
      if (webAccessBlocked) {
        throw new BadRequestError({ message: webAccessBlocked });
      }
      const gatewayTarget = await extractGatewayTarget(account.accountType as PamAccountType, rawConnectionDetails);
      const targetHost = selectedHost || gatewayTarget.host;

      const user = await userDAL.findById(userId);
      const sessionDurationMs = sessionDurationCapMs;
      const expiresAt = new Date(Date.now() + sessionDurationMs);

      session = await pamSessionDAL.transaction(async (tx) => {
        await assertUserStillActiveInOrg({ orgId, userId, membershipDAL, orgDAL, tx });

        return pamSessionDAL.create(
          {
            status: PamSessionStatus.Starting,
            accessMethod: PamAccessMethod.Web,
            expiresAt,
            accountName,
            accountType: account.accountType,
            actorEmail,
            actorIp,
            actorName,
            actorUserAgent,
            projectId,
            accountId: account.id,
            userId,
            gatewayId: effectiveGatewayId,
            reason: accessReason?.trim() || null,
            folderName: account.folderName,
            selectedHost: targetHost
          },
          tx
        );
      });

      const createdSession = session;
      const isRdp = account.accountType === PamAccountType.Windows || account.accountType === PamAccountType.WindowsAd;

      // Certs are minted per gateway, so each attempt has to re-mint. `eager` opens the tunnel
      // during setup, so an unreachable gateway fails here where another member can still be tried.
      const attempt = await gatewayRoutingService.runWithPoolFailover(
        {
          gatewayId: account.gatewayId ?? account.templateGatewayId,
          poolId: account.gatewayPoolId ?? account.templateGatewayPoolId,
          ...combineGatewayOptions(resultPolicyGatewayOptions(account), recordingGatewayOptions(account))
        },
        async (gatewayId) => {
          // Checked per attempt, since a pool can mix gateways that run the session with ones that need the platform's
          // drivers, because they are older or can't start their worker
          const runsOnGateway =
            handlerEntry.runsOnGateway === true &&
            gatewayRunsWebAccess(await gatewayReadService.findGatewayById({ gatewayId }));
          let protocol = runsOnGateway ? GatewayProxyProtocol.PamWebAccess : GatewayProxyProtocol.Pam;
          if (isRdp) protocol = GatewayProxyProtocol.PamRdpBrowser;

          const attemptGatewayDetails = await gatewayConnectionService.getPAMConnectionDetails({
            gatewayId,
            sessionId: createdSession.id,
            accountType: handlerEntry.gatewayAccountType,
            host: targetHost,
            port: gatewayTarget.port,
            duration: sessionDurationMs,
            actorMetadata: {
              id: userId,
              type: ActorType.USER,
              name: user?.email ?? ""
            },
            // The platform opens this tunnel itself, so no client version gates the transport.
            clientSupportsDirect: true
          });

          if (!attemptGatewayDetails) {
            throw new BadRequestError({ message: "Failed to obtain gateway connection details" });
          }

          return {
            gatewayDetails: attemptGatewayDetails,
            runsOnGateway,
            server: await gatewayConnectionService.openProxy({
              protocol,
              ...attemptGatewayDetails,
              longLived: true,
              eager: true
            })
          };
        }
      );

      const { gatewayDetails } = attempt.result;
      proxyServer = attempt.result.server;

      // The tunnel is open from here rather than from whenever the session handler first dials, so
      // a socket that closed during setup has to be caught: its "close" fired before the listener
      // further down was attached, and nothing else would release the channel until session expiry.
      if (socket.readyState !== socket.OPEN) {
        await cleanup();
        return;
      }

      // The row was written against the first pick. Cancellation and credential fetch look the
      // session up by gateway, so it has to name the one that actually answered.
      if (attempt.gatewayId !== effectiveGatewayId) {
        await pamSessionDAL.updateById(createdSession.id, { gatewayId: attempt.gatewayId });
      }

      sessionGatewayDetails = gatewayDetails;

      const isNearSessionExpiry = () => Date.now() >= expiresAt.getTime() - 30_000;

      const boundSendMessage = (msg: TWebSocketServerMessage) => sendMessage(socket, msg);
      const boundSendSessionEnd = (reason: SessionEndReason) =>
        sendMessage(socket, { type: TerminalServerMessageType.SessionEnd, reason });
      const handlerCleanup = () => {
        if (!cleanedUp) void cleanup();
      };

      const ctx: TSessionContext = {
        socket,
        relayPort: proxyServer.port,
        resourceName: account.name,
        maxRowsReturned: resolveMaxRowsReturned(account.templatePolicies),
        sessionId: session.id,
        sendMessage: boundSendMessage,
        sendSessionEnd: boundSendSessionEnd,
        isNearSessionExpiry,
        onCleanup: handlerCleanup,
        earlyMessages,
        releaseEarlyBuffer,
        getAiAccess: async () => {
          if (aiAccess === OrgAiAccess.NoAccess) return aiAccess;
          const configured = await aiService.getOrgAiModel(orgId);
          if (!configured) return OrgAiAccess.NoModel;
          return aiAccess === OrgAiAccess.Allowed && configured.connectionId === aiConnectionId
            ? OrgAiAccess.Allowed
            : OrgAiAccess.NoAccess;
        },
        reserveAiGeneration: () => reserveAiGeneration(userId, orgId),
        generateStructuredOutput: (args) => {
          if (aiAccess !== OrgAiAccess.Allowed || !aiConnectionId)
            throw new BadRequestError({ message: "AI isn't available in this session." });
          return aiService.generateStructuredOutputForOrg({ ...args, orgId, connectionId: aiConnectionId });
        }
      };

      try {
        handlerResult = attempt.result.runsOnGateway
          ? await handleGatewayWebAccessSession(ctx, {
              accountType: account.accountType,
              dialectName: handlerEntry.hasAiQueryAssist ? handlerEntry.dialectName : undefined
            })
          : await handlerEntry.handler(ctx, {
              connectionDetails: rawConnectionDetails,
              credentials: await decrypt(projectId, account.encryptedCredentials)
            });
      } finally {
        releaseEarlyBuffer();
      }

      // RDP sessions are activated by the gateway after credential exchange,
      // not by the web access service.
      if (!isRdp) {
        await pamSessionDAL.activateSession(session.id);
      }

      logger.info({ accountId, sessionId: session.id }, "Web access session established");

      await auditLogService.createAuditLog({
        ...auditLogInfo,
        orgId,
        projectId,
        event: {
          type: EventType.PAM_ACCOUNT_ACCESS,
          metadata: {
            accountId,
            resourceName: account.name,
            accountName,
            duration: expiresAt.toISOString(),
            reason: accessReason ?? undefined
          }
        }
      });

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!cleanedUp) {
            void cleanup();
            sendSessionEndAndClose(socket, SessionEndReason.IdleTimeout);
          }
        }, WS_IDLE_TIMEOUT_MS);
      };

      resetIdleTimer();

      let endingAsTerminated = false;
      const endAsTerminated = async () => {
        if (cleanedUp || endingAsTerminated) return;
        endingAsTerminated = true;
        await cleanup();
        sendSessionEndAndClose(socket, SessionEndReason.Terminated);
      };

      const endIfTerminated = async ({ fromPrimary = false }: { fromPrimary?: boolean } = {}) => {
        const sessionId = session?.id;
        if (!sessionId || cleanedUp) return;
        try {
          if (await pamSessionDAL.isSessionTerminated(sessionId, { fromPrimary })) await endAsTerminated();
        } catch (err) {
          logger.error(err, `Failed to check session termination [sessionId=${sessionId}]`);
        }
      };

      let isAlive = true;

      socket.on("pong", () => {
        isAlive = true;
      });

      pingInterval = setInterval(() => {
        if (!isAlive) {
          socket.terminate();
          return;
        }
        isAlive = false;
        if (socket.readyState === socket.OPEN) {
          socket.ping();
        }

        void endIfTerminated();
      }, WS_PING_INTERVAL_MS);

      if (session) {
        unregisterTermination = terminations.register(session.id, () => void endAsTerminated());
        // A termination that landed during setup was published before this handler existed, and the replica may lag it.
        void endIfTerminated({ fromPrimary: true });
      }

      socket.on("message", () => {
        resetIdleTimer();
      });

      expiryTimer = setTimeout(() => {
        if (!cleanedUp) {
          void cleanup();
          sendSessionEndAndClose(socket, SessionEndReason.SessionCompleted);
        }
      }, sessionDurationMs);

      socket.on("close", () => {
        logger.info({ accountId, sessionId: session?.id }, "WebSocket connection closed");
        void cleanup();
      });

      socket.on("error", (err: Error) => {
        logger.error(err, "WebSocket error");
        void cleanup();
      });
    } catch (err) {
      logger.error(err, "Failed to establish web access session");
      await cleanup();
      sendSessionEndAndClose(socket, SessionEndReason.SetupFailed);
    }
  };

  return {
    issueWebSocketTicket,
    handleWebSocketConnection
  };
};
