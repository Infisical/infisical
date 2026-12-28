import http from "node:http";
import { Readable } from "node:stream";

import { AgentVaultAccessState, TAgentVaultAccessService } from "@app/domains/agent-vault/agent-vault/ce/module";
import { TBlocklistService } from "@app/domains/domains";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthModeJwtTokenPayload } from "@app/domains/platform/user-accounts/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { OauthProductResource } from "@app/lib/auth/oauth";
import { createKeyedConcurrencyLimiter } from "@app/lib/concurrency/concurrency-limiter";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { ForbiddenRequestError, NotFoundError, UnauthorizedError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import {
  AGENT_VAULT_MANAGED_MCP_PATH_PREFIX,
  getMcpGatewayResource,
  isManagedMcpGateway,
  isManagedMcpGatewayServedOnInstance,
  isUuid
} from "../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { mcpSessionActiveEvent } from "../agent-vault-proxy/agent-vault-mcp-usage-telemetry";
import { TAgentVaultLiveMcpGateway, TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultProxyServiceFactory } from "../agent-vault-proxy/agent-vault-proxy-service";
import { serveToolsCall, serveToolsList } from "./aggregator";
import { hashManagedMcpToken, managedMcpAuthCacheFactory, TManagedMcpAuth } from "./auth-cache";
import { DECISION, TMcpCallDeps } from "./exchange";
import {
  acceptsEventStream,
  detectEra,
  headerValues,
  jsonRpcErrorBody,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  jsonRpcResultBody,
  MCP_CLIENT_NAME,
  MCP_ERA_MODERN,
  MCP_MANAGED_VERSION,
  MCP_META_SERVER_INFO,
  McpHttpError,
  mcpSupportedVersions,
  parseInboundMcp,
  validateMcpRoutingHeaders
} from "./jsonrpc";
import { mcpMaskPoolFactory } from "./masking";
import { McpResponse, TMcpRequest, TMcpRequestLog } from "./mcp-request";
import { recordManagedMcpRequest, TManagedMcpRefusalReason } from "./metrics";
import {
  MCP_LIMITS,
  mcpCallSlotsFactory,
  mcpDnsResolverFactory,
  mcpMaskingBudgetFactory,
  mcpRateWindowsFactory
} from "./protection";
import { mcpRejectedRefreshMemoFactory } from "./rejected-refresh-memo";
import { TManagedSessionLogBuffer } from "./session-logs";
import { MCP_TEXT } from "./texts";
import { TManagedMcpUsage } from "./usage";
import { mcpVersionMemoFactory } from "./version-memo";

// The claims Infisical's own verification checks first (verifyResourceAccessToken), all readable without the database:
// a valid signature, an access token issued to an OAuth client for Agent Vault MCP, and this gateway's URL as its
// audience.
const isAppTokenForResource = (token: string, resource: string) => {
  let payload: AuthModeJwtTokenPayload;
  try {
    payload = crypto.jwt().verify(token, getConfig().AUTH_SECRET) as AuthModeJwtTokenPayload;
  } catch {
    return false;
  }
  return (
    payload.authTokenType === AuthTokenType.ACCESS_TOKEN &&
    Boolean(payload.oauthClientId) &&
    payload.oauthResourceKind === OauthProductResource.AgentVaultMcp &&
    payload.aud === resource &&
    !payload.subOrganizationId
  );
};

type TAgentVaultManagedMcpGatewayServiceFactoryDep = {
  keyStore: Pick<
    TKeyStoreFactory,
    | "getItem"
    | "getItemPrimary"
    | "setItemWithExpiry"
    | "deleteItem"
    | "incrementByIfUnderLimitWithFixedExpiry"
    | "incrementByWithFixedExpiry"
    | "claimSortedSetSlot"
    | "releaseSortedSetSlot"
  >;
  agentVaultProxyDAL: Pick<TAgentVaultProxyDALFactory, "findLiveManagedMcpGatewayByProjectId">;
  agentVaultProxyService: Pick<
    TAgentVaultProxyServiceFactory,
    "resolveManagedMcpSession" | "refreshCredential" | "reportMissingScopes"
  >;
  agentVaultAccessService: Pick<TAgentVaultAccessService, "getAccess">;
  blocklistService: Pick<TBlocklistService, "findBlock">;
  managedMcpSessionLogBuffer: Pick<TManagedSessionLogBuffer, "record">;
  managedMcpUsage: Pick<TManagedMcpUsage, "recordToolCall">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  // Whether the limits that keep tenants on shared pods from crowding each other apply: the rate windows, an org's
  // calls across pods and its masking budget. True where the rate limiter is registered, which is Infisical Cloud.
  // Sizes, timeouts and the per-pod and per-sign-in caps hold everywhere.
  enforceTenantLimits: boolean;
};

export type TAgentVaultManagedMcpGatewayServiceFactory = ReturnType<typeof agentVaultManagedMcpGatewayServiceFactory>;

const FREE_TIER_MEMO_MS = 60_000;
const MAX_FREE_TIER_MEMO = 10_000;
const TOKEN68_PATTERN = /^[A-Za-z0-9\-._~+/]+=*$/;

type TResolveOutcome =
  | { kind: "ok"; auth: TManagedMcpAuth }
  | { kind: "refused"; message: string; reason: TManagedMcpRefusalReason }
  | { kind: "invalid" }
  | { kind: "busy" }
  | { kind: "error" };

// Every value a header was sent with. Node's `headers` keeps only the first Authorization and Content-Type, so a
// request sent with two would be served with one of them while an intermediary may have acted on the other.
const distinctHeaderValues = (raw: Pick<http.IncomingMessage, "headersDistinct">, name: string) =>
  raw.headersDistinct[name] ?? [];

// The one Authorization header a request may carry. Undefined with no header; null for one that can't be used.
export const readMcpBearer = (raw: Pick<http.IncomingMessage, "headersDistinct">): string | null | undefined => {
  const values = distinctHeaderValues(raw, "authorization");
  if (values.length === 0) return undefined;
  if (values.length > 1) return null;
  const [scheme, ...rest] = values[0].split(" ");
  if (scheme.toLowerCase() !== "bearer" || rest.length === 0) return null;
  const token = rest.join(" ").replace(/^ +/, "");
  if (!token || token.length > MCP_LIMITS.maxBearerLength || !TOKEN68_PATTERN.test(token)) return null;
  return token;
};

const isInfisicalBlock = (error: unknown) =>
  error instanceof ForbiddenRequestError && (error.name === "AccountBlocked" || error.name === "OrganizationBlocked");

const isFreeLimit = (error: unknown) =>
  error instanceof RuleViolationError && error.name === "AgentVaultFreeLimitReached";

const isTokenRefused = (error: unknown) =>
  error instanceof UnauthorizedError || error instanceof AuthenticationRefusedError || error instanceof NotFoundError;

export const agentVaultManagedMcpGatewayServiceFactory = ({
  keyStore,
  agentVaultProxyDAL,
  agentVaultProxyService,
  agentVaultAccessService,
  blocklistService,
  managedMcpSessionLogBuffer,
  managedMcpUsage,
  telemetryService,
  enforceTenantLimits
}: TAgentVaultManagedMcpGatewayServiceFactoryDep) => {
  const authCache = managedMcpAuthCacheFactory(keyStore);
  const rateWindows = mcpRateWindowsFactory(keyStore, { enforce: enforceTenantLimits });
  const callSlots = mcpCallSlotsFactory(keyStore, { enforce: enforceTenantLimits });
  const maskingBudget = mcpMaskingBudgetFactory(keyStore, { enforce: enforceTenantLimits });
  const versionMemo = mcpVersionMemoFactory(keyStore);
  // One masking child per pod, started with the first reply that needs masking.
  const maskPool = mcpMaskPoolFactory();
  const callDeps: TMcpCallDeps = {
    rateWindows,
    callSlots,
    maskingBudget,
    dns: mcpDnsResolverFactory({ enforce: enforceTenantLimits }),
    rejectedRefreshMemo: mcpRejectedRefreshMemoFactory(keyStore),
    maskPool,
    authCache,
    sessionLogs: managedMcpSessionLogBuffer,
    agentVaultProxyService
  };
  const aggregatorDeps = { versionMemo, callSlots, rateWindows, usage: managedMcpUsage, telemetry: telemetryService };

  // Resolves on a cache miss share one lookup per MCP gateway and token on this pod, and at most a few run at once, so
  // a burst of new tokens can't take the database pool from the rest of the API. Keyed by the gateway too: a token
  // sent to two gateways at once is checked for each, never answered for one with what it resolved to at the other.
  const resolves = new Map<string, Promise<TResolveOutcome>>();
  const resolveLimiter = createKeyedConcurrencyLimiter({
    globalLimit: MCP_LIMITS.resolveConcurrency,
    perKeyLimit: enforceTenantLimits ? MCP_LIMITS.orgResolveConcurrency : MCP_LIMITS.resolveConcurrency,
    maxWaitMs: MCP_LIMITS.resolveWaitMs,
    maxQueueDepth: 256,
    maxTrackedKeys: 10_000,
    maxTotalInFlight: 1_024
  });

  const bodyReads = createKeyedConcurrencyLimiter({
    globalLimit: MCP_LIMITS.podBodyReads,
    perKeyLimit: MCP_LIMITS.signInBodyReads,
    maxWaitMs: MCP_LIMITS.bodyReadWaitMs,
    maxQueueDepth: 256,
    maxTrackedKeys: 10_000,
    maxTotalInFlight: 1_024
  });

  // Whether the org brokers on the free tier, which picks its rate limits. Plan state, not request state, so a pod keeps
  // it a minute; an org it can't read gets the free tier's.
  const freeTier = new Map<string, { isFree: boolean; at: number }>();
  const isFreeTier = async (rootOrgId: string) => {
    const memo = freeTier.get(rootOrgId);
    if (memo && Date.now() - memo.at < FREE_TIER_MEMO_MS) return memo.isFree;
    let isFree = true;
    try {
      const { state } = await agentVaultAccessService.getAccess(rootOrgId);
      isFree = state === AgentVaultAccessState.Free || state === AgentVaultAccessState.LimitReached;
    } catch (error) {
      logger.warn(
        error,
        `agentVaultManagedMcp: couldn't read the org's plan, using the free tier's limits [orgId=${rootOrgId}]`
      );
    }
    if (freeTier.size >= MAX_FREE_TIER_MEMO) freeTier.delete(freeTier.keys().next().value as string);
    freeTier.set(rootOrgId, { isFree, at: Date.now() });
    return isFree;
  };

  const $resolve = async (gateway: TAgentVaultLiveMcpGateway, token: string): Promise<TResolveOutcome> => {
    const admission = await resolveLimiter.tryRun(gateway.rootOrgId, async (): Promise<TResolveOutcome> => {
      try {
        const { resolved, signIn } = await agentVaultProxyService.resolveManagedMcpSession({
          managedMcpGateway: gateway,
          accessToken: token
        });
        const auth: TManagedMcpAuth = {
          mcpGatewayId: gateway.id,
          resolved,
          signIn: {
            userId: signIn.userId,
            userEmail: signIn.userEmail,
            orgId: signIn.orgId,
            rootOrgId: signIn.rootOrgId
          },
          expiresAtMs: signIn.expiresAt ? new Date(signIn.expiresAt).getTime() : null,
          validUntilMs: Date.now() + MCP_LIMITS.authCacheTtlSeconds * 1000
        };
        void authCache.put(token, auth);
        void telemetryService
          .sendPostHogEvents(
            mcpSessionActiveEvent({
              sessionId: resolved.sessionId,
              orgId: gateway.orgId,
              member: { id: signIn.userId, email: signIn.userEmail },
              hosting: "managed",
              clientKey: resolved.session.client?.key
            })
          )
          .catch(() => {});
        return { kind: "ok", auth };
      } catch (error) {
        if (isTokenRefused(error)) return { kind: "invalid" };
        if (isInfisicalBlock(error)) return { kind: "refused", message: (error as Error).message, reason: "blocked" };
        if (isFreeLimit(error)) return { kind: "refused", message: (error as Error).message, reason: "free-limit" };
        logger.error(error, `agentVaultManagedMcp: could not check an app's access token [mcpGatewayId=${gateway.id}]`);
        return { kind: "error" };
      }
    });
    return admission.admitted ? admission.value : { kind: "busy" };
  };

  const authenticate = async (gateway: TAgentVaultLiveMcpGateway, token: string): Promise<TResolveOutcome> => {
    const cached = await authCache.get(token, gateway.id);
    if (cached) {
      // The blocklist lives in memory on every pod and changes without touching the cache, so it is matched every time.
      const block = blocklistService.findBlock({
        orgIds: [cached.signIn.orgId, cached.signIn.rootOrgId],
        userId: cached.signIn.userId,
        email: cached.signIn.userEmail
      });
      if (block) return { kind: "refused", message: block.message, reason: "blocked" };
      return { kind: "ok", auth: cached };
    }
    const key = `${gateway.id}:${hashManagedMcpToken(token)}`;
    let pending = resolves.get(key);
    if (!pending) {
      pending = $resolve(gateway, token).finally(() => resolves.delete(key));
      resolves.set(key, pending);
    }
    const outcome = await pending;
    // Never reached while the key above names the gateway; kept so a sign-in can't be served at a gateway it wasn't
    // made for if that ever changes.
    if (outcome.kind === "ok" && outcome.auth.mcpGatewayId !== gateway.id) return { kind: "invalid" };
    return outcome;
  };

  const readBody = async (stream: Readable | undefined, raw: http.IncomingMessage): Promise<Buffer> => {
    const { headers } = raw;
    const contentTypes = distinctHeaderValues(raw, "content-type");
    const unsupported = (message: string) => new McpHttpError(415, JSONRPC_INVALID_REQUEST, message);
    if (contentTypes.length !== 1) throw unsupported(MCP_TEXT.sendJson);
    const [mediaType, ...params] = contentTypes[0].split(";").map((part) => part.trim());
    // An RFC 2231 parameter (charset*=) is read differently by different parsers, so it is refused like the CLI does.
    if (mediaType.toLowerCase() !== "application/json" || params.some((param) => param.split("=")[0].includes("*"))) {
      throw unsupported(MCP_TEXT.sendJson);
    }
    const charset = params.find((param) => param.toLowerCase().startsWith("charset="));
    if (charset) {
      const value = charset.slice("charset=".length).replace(/^"|"$/g, "").toLowerCase();
      if (value !== "utf-8" && value !== "utf8") throw unsupported(MCP_TEXT.sendUtf8);
    }
    const encoding = headers["content-encoding"];
    if (encoding && String(encoding).toLowerCase() !== "identity") throw unsupported(MCP_TEXT.sendUncompressed);
    const tooLarge = () =>
      new McpHttpError(413, JSONRPC_INVALID_REQUEST, MCP_TEXT.tooLarge(MCP_LIMITS.requestBodyBytes / 1024 / 1024));
    if (Number(headers["content-length"] ?? 0) > MCP_LIMITS.requestBodyBytes) throw tooLarge();
    if (!stream) return Buffer.alloc(0);

    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => stream.destroy(new Error("body timeout")), MCP_LIMITS.requestBodyTimeoutMs);
    try {
      for await (const chunk of stream) {
        size += (chunk as Buffer).length;
        if (size > MCP_LIMITS.requestBodyBytes) throw tooLarge();
        chunks.push(chunk as Buffer);
      }
    } catch (error) {
      if (error instanceof McpHttpError) throw error;
      throw new McpHttpError(400, JSONRPC_PARSE_ERROR, MCP_TEXT.unreadable);
    } finally {
      clearTimeout(timer);
    }
    return Buffer.concat(chunks);
  };

  const writeLog = (
    log: TMcpRequestLog,
    startedAt: number,
    extra: { sessionId?: string; projectId: string; mcpGatewayId?: string }
  ) => {
    recordManagedMcpRequest(log.method, log.refusal);
    const line =
      `agentVaultManagedMcp: MCP request [projectId=${extra.projectId}]` +
      `${extra.mcpGatewayId ? ` [mcpGatewayId=${extra.mcpGatewayId}]` : ""} [decision=${log.decision}] ` +
      `[status=${log.status}] [durationMs=${Date.now() - startedAt}]` +
      `${log.method ? ` [mcpMethod=${log.method.slice(0, MCP_LIMITS.maxLoggedName)}]` : ""}` +
      `${log.service ? ` [service=${log.service}]` : ""}` +
      `${log.reason ? ` [reason=${log.reason}]` : ""}` +
      `${extra.sessionId ? ` [sessionId=${extra.sessionId}]` : ""}`;
    if (log.status === 405) logger.debug(line);
    else if (log.decision === DECISION.brokered) logger.info(line);
    // A named refusal (busy, a check that couldn't run, an upstream that failed) is load or someone else's server, and
    // arrives once per request while it lasts. A failure of the gateway's own is logged with its stack where it is
    // caught.
    else if (log.decision === DECISION.error && log.refusal !== "none") logger.warn(line);
    else if (log.decision === DECISION.error) logger.error(line);
    else if (log.decision === DECISION.blocked) logger.warn(line);
    else logger.debug(line);
  };

  // A modern server answers an unknown method with 404, which tells a client it isn't talking to an old one; a legacy
  // one answers it inside a 200.
  const writeMethodNotFound = (req: TMcpRequest, res: McpResponse) => {
    const status = req.era === MCP_ERA_MODERN ? 404 : 200;
    req.log.status = status;
    res.error(
      status,
      req.msg.id,
      JSONRPC_METHOD_NOT_FOUND,
      MCP_TEXT.methodNotFound(req.msg.method.slice(0, MCP_LIMITS.maxLoggedName))
    );
  };

  const dispatch = async (req: TMcpRequest, res: McpResponse, metadataUrl: string) => {
    const { msg } = req;
    if (msg.method.startsWith("notifications/") || msg.id === null) {
      // notifications/cancelled is ignored: a call is cancelled only when its own client disconnects.
      if (msg.id !== null) {
        writeMethodNotFound(req, res);
        return;
      }
      req.log.status = 202;
      res.empty(202);
      return;
    }
    const serverInfo = { name: MCP_CLIENT_NAME, version: MCP_MANAGED_VERSION };
    switch (msg.method) {
      case "initialize":
        res.json(
          200,
          jsonRpcResultBody(
            msg.id,
            JSON.stringify({
              protocolVersion: req.version,
              capabilities: { tools: {} },
              serverInfo,
              instructions: MCP_TEXT.instructions
            })
          )
        );
        return;
      case "server/discover":
        if (req.era !== MCP_ERA_MODERN) {
          writeMethodNotFound(req, res);
          return;
        }
        res.json(
          200,
          jsonRpcResultBody(
            msg.id,
            JSON.stringify({
              resultType: "complete",
              supportedVersions: mcpSupportedVersions(),
              capabilities: { tools: {} },
              _meta: { [MCP_META_SERVER_INFO]: serverInfo },
              instructions: MCP_TEXT.instructions,
              ttlMs: 0,
              cacheScope: "private"
            })
          )
        );
        return;
      case "ping":
        if (req.era === MCP_ERA_MODERN) {
          writeMethodNotFound(req, res);
          return;
        }
        res.json(200, jsonRpcResultBody(msg.id, "{}"));
        return;
      case "tools/list":
        await serveToolsList(aggregatorDeps, req, res, metadataUrl);
        return;
      case "tools/call":
        await serveToolsCall(aggregatorDeps, req, res, metadataUrl);
        return;
      default:
        writeMethodNotFound(req, res);
    }
  };

  // The managed MCP gateway's one route. Every check runs in the order the CLI's MCP gateway runs them, and every answer
  // is written here: a JSON-RPC message, or an event stream for a tool call that runs long.
  const handleRequest = async ({
    projectId,
    raw,
    rawResponse,
    body,
    ip
  }: {
    projectId: string;
    raw: http.IncomingMessage;
    rawResponse: http.ServerResponse;
    body: Readable | undefined;
    ip: string;
  }) => {
    const startedAt = Date.now();
    const res = new McpResponse(rawResponse);
    const log: TMcpRequestLog = { decision: DECISION.blocked, status: 0, refusal: "none" };
    let sessionId: string | undefined;
    let mcpGatewayId: string | undefined;
    // The request's own id once its body has been read, so an answer after that names the request it is for.
    let messageId: string | null = null;

    // Registered before anything is awaited, so an app that leaves while its sign-in is checked still aborts the
    // upstream call, whatever stage it is at.
    const disconnect = new AbortController();
    rawResponse.once("close", () => {
      if (!rawResponse.writableFinished) disconnect.abort();
    });

    const refuse = (
      status: number,
      code: number,
      message: string,
      refusal: TManagedMcpRefusalReason,
      headers: Record<string, string> = {},
      decision: string = DECISION.blocked
    ) => {
      log.status = status;
      log.refusal = refusal;
      log.decision = decision;
      log.reason = refusal;
      res.error(status, null, code, message, headers);
    };
    const refuseRateLimited = (code: number) =>
      refuse(429, code, MCP_TEXT.rateLimited, "rate-limited", { "retry-after": "60" });

    try {
      if (!isManagedMcpGatewayServedOnInstance() || !isUuid(projectId)) {
        refuse(404, JSONRPC_INVALID_REQUEST, MCP_TEXT.notFound, "not-found");
        return;
      }
      const resource = getMcpGatewayResource({ projectId, hosting: "managed" });
      const { SITE_URL } = getConfig();
      const metadataUrl = `${SITE_URL}/.well-known/oauth-protected-resource${AGENT_VAULT_MANAGED_MCP_PATH_PREFIX}${projectId}/mcp`;
      const challenge = (error?: string) =>
        `Bearer resource_metadata="${metadataUrl}"${error ? `, error="${error}"` : ""}`;
      const refuseInvalidToken = () =>
        refuse(401, JSONRPC_INVALID_REQUEST, MCP_TEXT.tokenEnded, "token-refused", {
          "www-authenticate": challenge("invalid_token")
        });

      // A page may only call from Infisical's own origin, which stops a site the user visits from reaching the gateway
      // through the user's browser.
      const origins = headerValues(raw.headers as Record<string, string | string[] | undefined>, "origin");
      if (origins.length > 1 || (origins.length === 1 && origins[0] !== new URL(SITE_URL as string).origin)) {
        refuse(403, JSONRPC_INVALID_REQUEST, MCP_TEXT.originRefused, "origin");
        return;
      }
      if (raw.method !== "POST") {
        refuse(405, JSONRPC_INVALID_REQUEST, MCP_TEXT.postOnly, "method", { allow: "POST" });
        return;
      }

      const token = readMcpBearer(raw);
      // A missing or unreadable token always gets the challenge: apps sign in from addresses their vendor shares across
      // every customer, so refusing an address would stop sign-in for all of them, and these cost nothing to refuse.
      if (!token) {
        if (token === null) {
          refuse(400, JSONRPC_INVALID_REQUEST, MCP_TEXT.malformedAuthorization, "unauthenticated", {
            "www-authenticate": challenge("invalid_request")
          });
        } else {
          refuse(401, JSONRPC_INVALID_REQUEST, MCP_TEXT.signIn, "unauthenticated", {
            "www-authenticate": challenge()
          });
        }
        return;
      }

      // The URL is public and the route skips the global rate limiter, so a token Infisical didn't sign for this URL is
      // refused before anything reads the database. The full check, against the gateway's org and the sign-in's
      // session, still runs below.
      if (!isAppTokenForResource(token, resource)) {
        refuseInvalidToken();
        return;
      }

      // One indexed replica read on every call, so turning the MCP gateway off applies on the next call.
      const gateway = await agentVaultProxyDAL.findLiveManagedMcpGatewayByProjectId({ projectId });
      if (!gateway || !isManagedMcpGateway(gateway) || gateway.orgId !== gateway.rootOrgId) {
        refuse(404, JSONRPC_INVALID_REQUEST, MCP_TEXT.notFound, "not-found");
        return;
      }
      mcpGatewayId = gateway.id;
      // 403, not 401: an MCP client signs in again on a 401, and the sign-in is kept while the gateway is off.
      if (!gateway.enabled) {
        refuse(403, JSONRPC_INVALID_REQUEST, MCP_TEXT.turnedOff, "turned-off");
        return;
      }

      const outcome = await authenticate(gateway, token);
      // Only a token Infisical signed for this URL gets this far, and refusing it cost a database read, so these count
      // against the address they came from, never against the org: anyone with an account could otherwise spend
      // another org's requests.
      if (outcome.kind === "invalid") {
        if (!(await rateWindows.unauthenticated(ip))) {
          refuseRateLimited(JSONRPC_INVALID_REQUEST);
          return;
        }
        refuseInvalidToken();
        return;
      }
      if (outcome.kind === "busy") {
        refuse(503, JSONRPC_INTERNAL_ERROR, MCP_TEXT.tooManySignIns, "busy", { "retry-after": "1" }, DECISION.error);
        return;
      }
      if (outcome.kind === "error") {
        refuse(
          503,
          JSONRPC_INTERNAL_ERROR,
          MCP_TEXT.cannotCheckSignIn,
          "unavailable",
          { "retry-after": "5" },
          DECISION.error
        );
        return;
      }

      // The org's window counts only requests whose token is the org's own.
      const freeTierOrg = await isFreeTier(gateway.rootOrgId);
      if (!(await rateWindows.org(gateway.rootOrgId, freeTierOrg))) {
        refuseRateLimited(JSONRPC_INTERNAL_ERROR);
        return;
      }

      if (outcome.kind === "ok") {
        sessionId = outcome.auth.resolved.sessionId;
        const revoked = await authCache.isRevoked(sessionId);
        if (revoked === null) {
          refuse(
            503,
            JSONRPC_INTERNAL_ERROR,
            MCP_TEXT.cannotCheckSignIn,
            "unavailable",
            { "retry-after": "5" },
            DECISION.error
          );
          return;
        }
        if (revoked) {
          refuse(401, JSONRPC_INVALID_REQUEST, MCP_TEXT.tokenEnded, "revoked", {
            "www-authenticate": challenge("invalid_token")
          });
          return;
        }
      }

      const reading = await bodyReads.tryRun(
        outcome.kind === "ok" ? outcome.auth.resolved.sessionId : `refused:${gateway.rootOrgId}`,
        () => readBody(body, raw)
      );
      if (!reading.admitted) {
        refuse(503, JSONRPC_INTERNAL_ERROR, MCP_TEXT.busy, "busy", { "retry-after": "1" }, DECISION.error);
        return;
      }
      const bodyBytes = reading.value;
      const msg = parseInboundMcp(bodyBytes);
      log.method = msg.method;
      messageId = msg.id;
      const { era, version } = detectEra(msg, raw.headers as Record<string, string | string[] | undefined>);
      if (era === MCP_ERA_MODERN)
        validateMcpRoutingHeaders(msg, raw.headers as Record<string, string | string[] | undefined>);

      const req: TMcpRequest = {
        call:
          outcome.kind === "ok"
            ? {
                gateway,
                auth: outcome.auth,
                token,
                isFreeTier: freeTierOrg,
                signal: disconnect.signal,
                deps: callDeps,
                log: { upstreamRequests: 0, upstreamRefused: 0 }
              }
            : null,
        msg,
        era,
        version,
        acceptsSse: acceptsEventStream(raw.headers as Record<string, string | string[] | undefined>),
        refusal: outcome.kind === "refused" ? outcome.message : null,
        resource,
        log
      };
      if (outcome.kind === "refused") log.refusal = outcome.reason;
      log.decision = DECISION.discovery;
      log.status = 200;
      await dispatch(req, res, metadataUrl);
      if (log.status === 200 && req.call?.log.upstreamRequests) {
        log.reason = `${log.reason ? `${log.reason} ` : ""}upstreamRequests=${req.call.log.upstreamRequests} upstreamRefused=${req.call.log.upstreamRefused}`;
      }
    } catch (error) {
      if (error instanceof McpHttpError) {
        log.status = error.status;
        log.refusal = "unreadable";
        log.reason = error.message;
        res.json(error.status, jsonRpcErrorBody(messageId, error.code, error.message, error.data));
      } else {
        logger.error(
          error,
          `agentVaultManagedMcp: request failed [projectId=${projectId}]${sessionId ? ` [sessionId=${sessionId}]` : ""}`
        );
        log.status = 503;
        log.decision = DECISION.error;
        log.refusal = "unavailable";
        if (!res.isEnded) {
          res.error(503, messageId, JSONRPC_INTERNAL_ERROR, MCP_TEXT.busy, { "retry-after": "5" });
        }
      }
    } finally {
      writeLog(log, startedAt, { sessionId, projectId, mcpGatewayId });
    }
  };

  // The masking child is this service's, so it ends with the server.
  const stop = () => maskPool.close();

  return { handleRequest, stop };
};
