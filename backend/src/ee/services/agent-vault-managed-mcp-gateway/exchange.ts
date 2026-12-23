import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { ForbiddenRequestError, UnauthorizedError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { openSafeHttpsStream, PRIVATE_ADDRESS_REFUSED_MESSAGE } from "@app/lib/validator/safe-request";

import { TAgentVaultLiveMcpGateway } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultProxyServiceFactory } from "../agent-vault-proxy/agent-vault-proxy-service";
import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import { AgentVaultCredentialType, AgentVaultOauthStatus } from "../agent-vault/agent-vault-enums";
import { hashManagedMcpToken, TManagedMcpAuth, TManagedMcpAuthCache } from "./auth-cache";
import {
  applyBrokering,
  challengedScopes,
  checkServicePolicy,
  injectCredential,
  insufficientScopeChallenge,
  isRefreshableCredential,
  TOutboundRequest,
  truncatePath
} from "./forward-fns";
import { askMcpHook, MCP_HOOK_FAILED_MESSAGE, TMcpHookRefusal } from "./hooks";
import {
  encodeMcpHeaderValue,
  isModernJsonRpcError,
  jsonString,
  MCP_CLIENT_NAME,
  MCP_ERA_MODERN,
  MCP_MANAGED_VERSION,
  MCP_MODERN_VERSION,
  strictObject,
  TMcpEra,
  TRawObject
} from "./jsonrpc";
import {
  compileMcpMasker,
  scanJsonElements,
  TMcpMaskingRules,
  TMcpMaskKind,
  TMcpMaskPool,
  TMcpMaskResult
} from "./masking";
import { recordManagedMcpCallsInFlight } from "./metrics";
import { MCP_LIMITS, TMcpCallSlots, TMcpDnsResolver, TMcpMaskingBudget, TMcpRateWindows } from "./protection";
import { TMcpRejectedRefreshMemo } from "./rejected-refresh-memo";
import { TManagedSessionLogBuffer, TManagedSessionLogRow } from "./session-logs";
import { POLICY_TEXT } from "./texts";

export const DECISION = {
  brokered: "brokered",
  passthrough: "passthrough",
  blocked: "blocked",
  error: "error",
  discovery: "discovery"
} as const;

export const EXCHANGE_CODE = {
  policyBlocked: "policy_blocked",
  hookDenied: "hook_denied",
  hookFailed: "hook_failed",
  responseUnmaskable: "response_unmaskable",
  privateDestination: "private_destination",
  upstreamUnreachable: "upstream_unreachable",
  sessionInvalid: "session_invalid",
  freeLimitReached: "free_limit_reached",
  blockedInInfisical: "blocked_in_infisical",
  busy: "busy",
  rateLimited: "rate_limited"
} as const;

export const VIA_MCP_GATEWAY = "mcp-gateway";

const MCP_NAME_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/;

export type TUpstreamAuthReply = { kind: "reconnect" | "unavailable" | "rejected"; message: string };

// What one upstream request came to, as the CLI's forward judged it and as the server answered.
export type TMcpExchange = {
  method: string;
  // The JSON-RPC id sent, null for a notification.
  id: string | null;
  decision: string;
  status: number;
  code?: string;
  // The refusal's text, for a refusal the gateway made itself.
  body?: string;
  hookRefusal?: TMcpHookRefusal;
  upstreamAuth?: TUpstreamAuthReply;
  // The request never reached the server: DNS, connect, TLS, a timeout.
  forwardError?: unknown;
  // The reply couldn't be read, and why, in words that never hold a body.
  replyError?: string;
  // The JSON-RPC response to the request's id, null when none arrived.
  reply: TRawObject | null;
  // The body was a JSON-RPC error only a 2026-07-28 server sends.
  modernError: boolean;
  brokered: boolean;
  withheld: boolean;
};

export const reachedServer = (x: TMcpExchange) =>
  !x.forwardError &&
  !x.hookRefusal &&
  !x.upstreamAuth &&
  x.decision !== DECISION.blocked &&
  x.decision !== DECISION.error;

export const replyError = (x: TMcpExchange): { code: number; message: string } | null => {
  const raw = x.reply?.get("error");
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as { code?: unknown; message?: unknown };
    if (typeof parsed.code !== "number" || !Number.isInteger(parsed.code)) return null;
    return { code: parsed.code, message: typeof parsed.message === "string" ? parsed.message : "" };
  } catch {
    return null;
  }
};

export const replyFor = (msg: TRawObject, id: string) =>
  jsonString(msg.get("id")) === id && msg.has("result") !== msg.has("error");

// An error a server couldn't tie to a request, such as one for a body it couldn't read. A POST carries one request,
// so it is that request's.
export const nullIdError = (msg: TRawObject) =>
  msg.has("error") && !msg.has("result") && (msg.get("id") ?? "").trim() === "null";

// Whether the reply answers the request's own id: the server took the request, so its status is about the request,
// not the protocol version.
export const answeredRequest = (x: TMcpExchange) => x.id !== null && x.reply !== null && replyFor(x.reply, x.id);

export const eraShapedFailure = (x: TMcpExchange) =>
  [400, 404, 405].includes(x.status) && reachedServer(x) && !x.modernError && !answeredRequest(x);

// A 2xx JSON-RPC error proves nothing: a legacy server can answer an uninitialized request that way too.
export const learnsModern = (x: TMcpExchange) =>
  reachedServer(x) && ((x.status >= 200 && x.status < 300 && Boolean(x.reply?.has("result"))) || x.modernError);

export const learnsLegacy = (x: TMcpExchange) =>
  reachedServer(x) && x.status >= 200 && x.status < 300 && Boolean(x.reply?.has("result")) && answeredRequest(x);

// A withheld reply was still brokered: the server ran the request with the service's credential.
export const countsAsBrokered = (x: TMcpExchange) => x.decision === DECISION.brokered || (x.withheld && x.brokered);

export type TMcpOutbound = {
  id: string | null;
  method: string;
  // Raw JSON per member, so the app's arguments reach the server with the bytes it sent.
  params: Record<string, string> | null;
  era: TMcpEra;
  // The legacy version header, when one is sent.
  version?: string;
  // The tool a tools/call names, for the Mcp-Name header and the session log.
  name?: string;
  paramHeaders?: Record<string, string>;
};

// The gateway's own ids, so no app's id ever reaches a server and no server's reply can be matched to another call.
// Random rather than counted: a counter shared by every org on the pod would show a server how much other traffic
// passed between its own calls.
export const newOutboundId = (prefix = "av") => `${prefix}-${randomUUID()}`;

const outboundBody = (msg: TMcpOutbound) => {
  const members = [`"jsonrpc":"2.0"`];
  if (msg.id !== null) members.push(`"id":${JSON.stringify(msg.id)}`);
  members.push(`"method":${JSON.stringify(msg.method)}`);
  if (msg.params) {
    const params = Object.entries(msg.params).map(([key, raw]) => `${JSON.stringify(key)}:${raw}`);
    members.push(`"params":{${params.join(",")}}`);
  }
  return `{${members.join(",")}}`;
};

// The whole URL with the host lowercased: one host can serve several MCP servers on different paths.
export const serverUrlOf = (svc: TResolvedService) => {
  const url = new URL(svc.mcp!.serverUrl);
  return url.toString();
};

export type TMcpCallDeps = {
  rateWindows: TMcpRateWindows;
  callSlots: Pick<TMcpCallSlots, "runInPodSlot">;
  maskingBudget: TMcpMaskingBudget;
  dns: TMcpDnsResolver;
  rejectedRefreshMemo: TMcpRejectedRefreshMemo;
  maskPool: Pick<TMcpMaskPool, "mask" | "hasRoom">;
  authCache: Pick<TManagedMcpAuthCache, "put">;
  sessionLogs: Pick<TManagedSessionLogBuffer, "record">;
  agentVaultProxyService: Pick<TAgentVaultProxyServiceFactory, "refreshCredential" | "reportMissingScopes">;
};

// One authenticated inbound request, and what its log line says.
export type TMcpCallContext = {
  gateway: TAgentVaultLiveMcpGateway;
  auth: TManagedMcpAuth;
  token: string;
  isFreeTier: boolean;
  // Aborted when the app disconnects.
  signal: AbortSignal;
  deps: TMcpCallDeps;
  log: { upstreamRequests: number; upstreamRefused: number; hook?: Record<string, unknown> };
};

export type TMcpServiceMasking = { rulesKey: string; rules: TMcpMaskingRules };

const maskings = new Map<string, TMcpServiceMasking | "unavailable">();
const MAX_CACHED_MASKINGS = 256;

// Whether the service's rules can be applied, kept per pod by the rules themselves: configuration any pod rebuilds,
// never request state. Compiling here only checks them; replies are masked in the masking child process. Null when the
// service masks nothing; "unavailable" when its rules won't compile under the caps, which refuses the service.
export const maskerFor = (svc: TResolvedService): TMcpServiceMasking | "unavailable" | null => {
  if (!svc.responseMasking) return null;
  const key = JSON.stringify(svc.responseMasking);
  const cached = maskings.get(key);
  if (cached) return cached;
  let masking: TMcpServiceMasking | "unavailable";
  try {
    compileMcpMasker(svc.responseMasking);
    masking = { rulesKey: createHash("sha256").update(key).digest("hex"), rules: svc.responseMasking };
  } catch (error) {
    logger.warn(
      `agentVaultManagedMcp: the service's response masking can't be applied, refusing it [serviceId=${svc.id}] [error=${(error as Error)?.name}]`
    );
    masking = "unavailable";
  }
  if (maskings.size >= MAX_CACHED_MASKINGS) maskings.delete(maskings.keys().next().value as string);
  maskings.set(key, masking);
  return masking;
};

const mcpDetailOf = (msg: TMcpOutbound) =>
  MCP_NAME_PATTERN.test(msg.method) && (!msg.name || MCP_NAME_PATTERN.test(msg.name))
    ? { calls: [{ method: msg.method, ...(msg.name ? { tool: msg.name } : {}) }], parsed: true }
    : { calls: [], parsed: false };

const hostPortOf = (url: URL) => {
  let host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return { host, port: url.port || (url.protocol === "http:" ? "80" : "443") };
};

export const toHookSession = (auth: TManagedMcpAuth) => {
  const { session, sessionId } = auth.resolved;
  return {
    id: sessionId,
    label: session.label,
    actor: { type: session.actor.type, id: session.actor.id, name: session.actor.name, email: session.actor.email },
    onBehalfOf: session.onBehalfOf,
    metadata: (session.metadata ?? {}) as Record<string, string>,
    source: session.source,
    client: session.client
  };
};

// Writes the session log row for one upstream request, never awaited.
export const recordSessionLogRow = (ctx: TMcpCallContext, row: Omit<TManagedSessionLogRow, "via" | "client">) => {
  if (!ctx.auth.resolved.sessionLogs.enabled) return;
  const { client } = ctx.auth.resolved.session;
  ctx.deps.sessionLogs.record({
    orgId: ctx.gateway.orgId,
    projectId: ctx.gateway.projectId,
    sessionId: ctx.auth.resolved.sessionId,
    proxyId: ctx.gateway.id,
    row: { ...row, via: VIA_MCP_GATEWAY, ...(client ? { client } : {}) }
  });
};

const isInfisicalRefusal = (error: unknown) =>
  (error instanceof RuleViolationError && error.name === "AgentVaultFreeLimitReached") ||
  (error instanceof ForbiddenRequestError && (error.name === "AccountBlocked" || error.name === "OrganizationBlocked"));

const isSessionGone = (error: unknown) =>
  error instanceof UnauthorizedError || error instanceof AuthenticationRefusedError;

// A reply that can't be read, or one masking withheld; the reason never holds the body.
class McpReplyError extends Error {
  constructor(
    public readonly reason: string,
    public readonly withheld = false
  ) {
    super(reason);
    this.name = "McpReplyError";
  }
}

export type TReplyReader = {
  // Masks one body or event in the masking child process; null when the service masks nothing.
  mask: ((data: string, kind: TMcpMaskKind) => Promise<TMcpMaskResult>) | null;
  id: string;
  limit: number;
  onProgress?: (rawParams: string) => void;
  chargeMasking: (ms: number) => void;
};

const scanned = (text: string) => {
  const scan = scanJsonElements(text, { maxElements: MCP_LIMITS.maxJsonElements, maxDepth: MCP_LIMITS.maxJsonDepth });
  if (!scan.ok) throw new McpReplyError(scan.reason === "too-deep" ? "reply nested too deep" : "reply too large");
};

const masked = async (reader: TReplyReader, text: string, kind: TMcpMaskKind) => {
  if (!reader.mask) return text;
  const { outcome, chargedMs } = await reader.mask(text, kind);
  reader.chargeMasking(chargedMs);
  if ("withheld" in outcome) throw new McpReplyError(outcome.reason, true);
  return outcome.body;
};

export const readJsonReply = async (res: http.IncomingMessage, reader: TReplyReader) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += (chunk as Buffer).length;
    if (size > reader.limit) throw new McpReplyError("reply too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return null;
  scanned(text);
  const msg = strictObject(await masked(reader, text, "body"));
  if (!msg || (!replyFor(msg, reader.id) && !nullIdError(msg))) throw new McpReplyError("unreadable reply");
  return msg;
};

const sseDataValue = (line: string) => {
  if (!line.startsWith("data")) return null;
  const rest = line.slice(4);
  if (rest === "") return "";
  if (rest[0] !== ":") return null;
  return rest.slice(1).startsWith(" ") ? rest.slice(2) : rest.slice(1);
};

// Reads events until the response to the request's id. Requests the server sends aren't relayed: the gateway declares
// no client capabilities, so a server has nothing to ask it.
export const readStreamReply = async (res: http.IncomingMessage, reader: TReplyReader) => {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let data: string[] | null = null;
  let dataBytes = 0;
  let first = true;

  const dispatch = async (): Promise<TRawObject | null> => {
    if (data === null) return null;
    const joined = data.join("\n");
    data = null;
    dataBytes = 0;
    scanned(joined);
    const msg = strictObject(await masked(reader, joined, "event"));
    if (!msg) return null;
    if (replyFor(msg, reader.id)) return msg;
    if (jsonString(msg.get("method")) === "notifications/progress" && !msg.has("id") && reader.onProgress) {
      const params = msg.get("params");
      if (params !== undefined) reader.onProgress(params);
    }
    return null;
  };

  // A blank line ends an event; only then is there anything to wait for, so every other line stays synchronous.
  const handleLine = (line: string): Promise<TRawObject | null> | null => {
    if (line === "") return data === null ? null : dispatch();
    const value = sseDataValue(line);
    if (value !== null) {
      dataBytes += Buffer.byteLength(value) + 1;
      if (dataBytes > reader.limit) throw new McpReplyError("reply too large");
      // Appended in place: copying the lines so far for each new one made a long event quadratic.
      if (data === null) data = [value];
      else data.push(value);
    }
    return null;
  };

  for await (const chunk of res) {
    pending += decoder.write(chunk as Buffer);
    if (first) {
      pending = pending.replace(/^﻿/, "");
      first = false;
    }
    if (Buffer.byteLength(pending) > reader.limit) throw new McpReplyError("reply too large");
    for (;;) {
      const end = pending.search(/\r\n|\r|\n/);
      // A lone CR at the end of what has arrived may be the first half of a CRLF; it waits for the next chunk.
      if (end < 0 || (pending[end] === "\r" && end === pending.length - 1)) break;
      const width = pending.startsWith("\r\n", end) ? 2 : 1;
      const line = pending.slice(0, end);
      pending = pending.slice(end + width);
      const ended = handleLine(line);
      // eslint-disable-next-line no-await-in-loop
      const reply = ended && (await ended);
      if (reply) return reply;
    }
  }
  pending += decoder.end();
  const lines = pending.split(/\r\n|\r|\n/);
  for (const line of lines) {
    const ended = handleLine(line);
    // eslint-disable-next-line no-await-in-loop
    const reply = ended && (await ended);
    if (reply) return reply;
  }
  const reply = await dispatch();
  if (reply) return reply;
  throw new McpReplyError("unreadable reply");
};

const mediaTypeOf = (res: http.IncomingMessage) =>
  String(res.headers["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

const wwwAuthenticateOf = (res: http.IncomingMessage) => {
  const value = res.headers["www-authenticate"];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
};

const upstreamAuthReply = (status: number, upstreamAuth: TUpstreamAuthReply) => ({ status, upstreamAuth });

// One message to a service's MCP server through the CLI's forward pipeline: the service's policy, its hook,
// substitutions, custom headers, the credential last, and an OAuth token's refresh on a 401. Counts no usage: only
// the tool calls an app asks for are billed, by the caller.
export const sendUpstream = async (
  ctx: TMcpCallContext,
  svc: TResolvedService,
  msg: TMcpOutbound,
  { limit, onProgress, signal }: { limit: number; onProgress?: (rawParams: string) => void; signal?: AbortSignal }
): Promise<TMcpExchange> => {
  const startedAt = new Date();
  const { rootOrgId } = ctx.gateway;
  const url = new URL(svc.mcp!.serverUrl);
  const { host, port } = hostPortOf(url);
  const loggedPath = truncatePath(url.pathname || "/");
  const base: TMcpExchange = {
    method: msg.method,
    id: msg.id,
    decision: DECISION.error,
    status: 502,
    reply: null,
    modernError: false,
    brokered: false,
    withheld: false
  };
  let hookLogEntry: TManagedSessionLogRow["hook"];
  const logIds = `[orgId=${ctx.gateway.orgId}] [projectId=${ctx.gateway.projectId}] [gatewayId=${ctx.gateway.id}] [serviceId=${svc.id}]`;

  const finish = (x: TMcpExchange) => {
    // A reply the gateway couldn't pass on is an error to the app, so the admin's row says so. The exchange itself stays
    // brokered: the server ran the request with the service's credential, so it is still counted.
    const logged = x.replyError
      ? { decision: DECISION.error, status: 502 }
      : { decision: x.decision, status: x.status };
    ctx.log.upstreamRequests += 1;
    if (logged.decision === DECISION.blocked || logged.decision === DECISION.error) ctx.log.upstreamRefused += 1;
    recordSessionLogRow(ctx, {
      ts: startedAt.toISOString(),
      method: "POST",
      host,
      port,
      path: loggedPath,
      status: logged.status,
      decision: logged.decision,
      service: svc.name,
      accessBundle: svc.accessBundleName,
      serviceType: "mcp",
      mcp: mcpDetailOf(msg),
      ...(hookLogEntry ? { hook: hookLogEntry } : {}),
      ...(x.withheld ? { withheld: true } : {})
    });
    return x;
  };
  const refuse = (code: string, body: string, status = 403, decision: string = DECISION.blocked) =>
    finish({ ...base, decision, status, code, body });

  const masker = maskerFor(svc);
  if (url.protocol !== "https:") return refuse(EXCHANGE_CODE.policyBlocked, POLICY_TEXT.mcpNeedsTls(svc));
  const policyRefusal = checkServicePolicy(svc, url.pathname || "/", { maskingUnavailable: masker === "unavailable" });
  if (policyRefusal) return refuse(EXCHANGE_CODE.policyBlocked, policyRefusal);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "accept-encoding": "identity",
    "user-agent": `${MCP_CLIENT_NAME}/${MCP_MANAGED_VERSION}`
  };
  if (msg.era === MCP_ERA_MODERN) {
    headers["mcp-protocol-version"] = MCP_MODERN_VERSION;
    headers["mcp-method"] = msg.method;
    if (msg.name) headers["mcp-name"] = encodeMcpHeaderValue(msg.name);
    Object.entries(msg.paramHeaders ?? {}).forEach(([name, value]) => {
      headers[`mcp-param-${name.toLowerCase()}`] = value;
    });
  } else if (msg.version) {
    headers["mcp-protocol-version"] = msg.version;
  }
  const request: TOutboundRequest = { url, headers, body: outboundBody(msg) };

  const resolve = ctx.deps.dns.resolverFor(rootOrgId);
  if (svc.hook) {
    let hookHost = "";
    try {
      // Normalized as the server's host is, so one hook host is one rate window however its URL writes it.
      hookHost = hostPortOf(new URL(svc.hook.url)).host;
    } catch {
      hookHost = "";
    }
    const decision =
      hookHost && !(await ctx.deps.rateWindows.destination(rootOrgId, hookHost))
        ? null
        : await askMcpHook({
            hook: svc.hook,
            payload: {
              proxyId: ctx.gateway.id,
              session: toHookSession(ctx.auth),
              service: {
                id: svc.id,
                name: svc.name,
                accessBundleId: svc.accessBundleId,
                accessBundleName: svc.accessBundleName
              },
              upstream: {
                method: "POST",
                url: url.toString(),
                headers: { ...headers },
                body: Buffer.from(request.body)
              }
            },
            signal: ctx.signal,
            orgId: rootOrgId,
            resolve
          });
    // A hook that can't be asked fails closed, as one that doesn't answer does.
    if (decision === null) {
      const hookRefusal: TMcpHookRefusal = { code: "hook-failed", message: MCP_HOOK_FAILED_MESSAGE, decision: "error" };
      return finish({
        ...base,
        status: 200,
        code: EXCHANGE_CODE.hookFailed,
        body: hookRefusal.message,
        hookRefusal
      });
    }
    ctx.log.hook = decision.logFields;
    if (!decision.allowed) {
      hookLogEntry = decision.sessionLogHook;
      return finish({
        ...base,
        decision: decision.refusal.decision,
        status: 200,
        code: decision.refusal.code === "hook-denied" ? EXCHANGE_CODE.hookDenied : EXCHANGE_CODE.hookFailed,
        body: decision.refusal.message,
        hookRefusal: decision.refusal
      });
    }
  }

  const { brokered, refusal } = applyBrokering(svc, request);
  base.brokered = brokered;
  if (refusal) return refuse(EXCHANGE_CODE.policyBlocked, refusal);

  // Asked before the server runs anything: a reply that couldn't be masked afterwards would be withheld.
  if (
    masker &&
    masker !== "unavailable" &&
    (!ctx.deps.maskPool.hasRoom(rootOrgId) || !(await ctx.deps.maskingBudget.hasRoom(rootOrgId, ctx.isFreeTier)))
  ) {
    return refuse(EXCHANGE_CODE.busy, "", 503, DECISION.error);
  }
  if (!(await ctx.deps.rateWindows.destination(rootOrgId, host))) {
    return refuse(EXCHANGE_CODE.rateLimited, "", 429, DECISION.error);
  }

  const callSignal = AbortSignal.any([
    ctx.signal,
    AbortSignal.timeout(MCP_LIMITS.callTimeoutMs),
    ...(signal ? [signal] : [])
  ]);
  const open = (sendHeaders: Record<string, string>) =>
    openSafeHttpsStream({
      url: request.url.toString(),
      method: "POST",
      headers: { ...sendHeaders, "content-length": String(Buffer.byteLength(request.body)) },
      body: Buffer.from(request.body),
      signal: callSignal,
      connectTimeoutMs: MCP_LIMITS.connectTimeoutMs,
      resolve,
      reservedIpsMaxAgeMs: MCP_LIMITS.reservedIpsMaxAgeMs,
      maxSockets: MCP_LIMITS.podCallSlots
    });

  const reportScopes = (scope: string | undefined, sent: TResolvedService["credential"]) => {
    const scopes = challengedScopes(scope);
    if (!scopes.length || sent.type !== AgentVaultCredentialType.Bearer) return;
    void ctx.deps.agentVaultProxyService
      .reportMissingScopes({
        proxyId: ctx.gateway.id,
        orgId: ctx.gateway.orgId,
        accessToken: ctx.token,
        managedMcpGateway: ctx.gateway,
        serviceId: svc.id,
        hostPattern: svc.hostPattern ?? "",
        rejectedTokenHash: hashManagedMcpToken(sent.value),
        requiredScopes: scopes
      })
      .catch((error: unknown) =>
        logger.warn(
          `agentVaultManagedMcp: could not record the scopes an MCP server asked for ${logIds} [error=${(error as Error)?.name}]`
        )
      );
  };

  // The CLI's handleUpstreamAuth: only for an OAuth token Infisical can refresh, so every other credential sees the
  // server's answer untouched. Returns the response to read, or the gateway's own answer in its place.
  const handleUpstreamAuth = async (
    res: http.IncomingMessage
  ): Promise<{ res: http.IncomingMessage } | Partial<TMcpExchange>> => {
    const sent = svc.credential;
    const reauthorize = (needsScopes: boolean) =>
      upstreamAuthReply(502, {
        kind: "reconnect",
        message: POLICY_TEXT.reauthorizationNeeded(svc, needsScopes)
      });
    const unavailable = () =>
      upstreamAuthReply(502, { kind: "unavailable", message: POLICY_TEXT.credentialUnavailable(svc) });

    if (res.statusCode === 403) {
      const challenge = insufficientScopeChallenge(403, wwwAuthenticateOf(res));
      if (!challenge) return { res };
      res.destroy();
      reportScopes(challenge.scope, sent);
      return reauthorize(true);
    }
    if (res.statusCode !== 401 || sent.type !== AgentVaultCredentialType.Bearer) return { res };
    res.destroy();
    if (await ctx.deps.rejectedRefreshMemo.has(svc.id, hashManagedMcpToken(sent.value))) return unavailable();

    let refreshed: Awaited<ReturnType<TMcpCallDeps["agentVaultProxyService"]["refreshCredential"]>>;
    try {
      refreshed = await ctx.deps.agentVaultProxyService.refreshCredential({
        proxyId: ctx.gateway.id,
        orgId: ctx.gateway.orgId,
        accessToken: ctx.token,
        managedMcpGateway: ctx.gateway,
        serviceId: svc.id,
        hostPattern: svc.hostPattern ?? "",
        rejectedTokenHash: hashManagedMcpToken(sent.value)
      });
    } catch (error) {
      if (isSessionGone(error)) return { status: 403, code: EXCHANGE_CODE.sessionInvalid, decision: DECISION.blocked };
      if (isInfisicalRefusal(error)) {
        return {
          status: 403,
          code: error instanceof RuleViolationError ? EXCHANGE_CODE.freeLimitReached : EXCHANGE_CODE.blockedInInfisical,
          decision: DECISION.blocked,
          body: (error as Error).message
        };
      }
      logger.warn(
        `agentVaultManagedMcp: the MCP server rejected the OAuth token and Infisical could not refresh it ${logIds} [error=${(error as Error)?.name}]`
      );
      return unavailable();
    }
    const fresh = refreshed.credential;
    if (
      fresh.type !== AgentVaultCredentialType.Bearer ||
      hashManagedMcpToken(fresh.value) === hashManagedMcpToken(sent.value)
    ) {
      return refreshed.status === AgentVaultOauthStatus.NeedsReauthorization ? reauthorize(false) : unavailable();
    }

    // Later requests in this call, and the next minute of calls on every pod, send the refreshed token.
    const swapped = { ...fresh, source: AgentVaultCredentialType.OAuth } as TResolvedService["credential"];
    // eslint-disable-next-line no-param-reassign
    svc.credential = swapped;
    void ctx.deps.authCache.put(ctx.token, ctx.auth);

    const retryHeaders = { ...request.headers };
    injectCredential(retryHeaders, swapped);
    const retry = await open(retryHeaders);
    if (retry.statusCode === 401) {
      retry.destroy();
      logger.warn(`agentVaultManagedMcp: the MCP server rejected the refreshed OAuth token too ${logIds}`);
      await ctx.deps.rejectedRefreshMemo.remember(svc.id, hashManagedMcpToken(fresh.value));
      return unavailable();
    }
    const challenge = insufficientScopeChallenge(retry.statusCode ?? 0, wwwAuthenticateOf(retry));
    if (challenge) {
      retry.destroy();
      reportScopes(challenge.scope, swapped);
      return reauthorize(true);
    }
    return { res: retry };
  };

  const slot = await ctx.deps.callSlots.runInPodSlot(rootOrgId, async (): Promise<TMcpExchange> => {
    recordManagedMcpCallsInFlight(1);
    let res: http.IncomingMessage | undefined;
    try {
      res = await open(request.headers);
      const authNeeded =
        res.statusCode === 401 || insufficientScopeChallenge(res.statusCode ?? 0, wwwAuthenticateOf(res));
      const staticCredential =
        svc.credential.type === AgentVaultCredentialType.Bearer ||
        svc.credential.type === AgentVaultCredentialType.Basic;
      // A stored credential an app can't fix by signing in itself: its own OAuth flow would only be overwritten.
      if (authNeeded && staticCredential && !isRefreshableCredential(svc.credential)) {
        res.destroy();
        logger.warn(`agentVaultManagedMcp: the MCP server rejected the service's credential ${logIds}`);
        return {
          ...base,
          decision: DECISION.brokered,
          ...upstreamAuthReply(502, {
            kind: "rejected",
            message: POLICY_TEXT.staticCredentialRejected(svc)
          })
        };
      }
      if (authNeeded && isRefreshableCredential(svc.credential)) {
        const handled = await handleUpstreamAuth(res);
        if (!("res" in handled)) return { ...base, decision: DECISION.brokered, ...handled } as TMcpExchange;
        res = handled.res;
      }

      const status = res.statusCode ?? 502;
      const x: TMcpExchange = {
        ...base,
        decision: brokered ? DECISION.brokered : DECISION.passthrough,
        status
      };
      if (msg.id === null) {
        res.destroy();
        return x;
      }
      const reader: TReplyReader = {
        mask:
          masker && masker !== "unavailable"
            ? (data, kind) => ctx.deps.maskPool.mask({ rootOrgId, ...masker, kind, data, signal: callSignal })
            : null,
        id: msg.id,
        limit,
        onProgress,
        chargeMasking: (ms) => ctx.deps.maskingBudget.charge(rootOrgId, ms)
      };
      const mediaType = mediaTypeOf(res);
      try {
        if (mediaType === "application/json") x.reply = await readJsonReply(res, reader);
        else if (mediaType === "text/event-stream") x.reply = await readStreamReply(res, reader);
        else res.resume();
      } catch (error) {
        if (error instanceof McpReplyError && error.withheld) {
          return {
            ...x,
            decision: DECISION.blocked,
            status: 502,
            code: EXCHANGE_CODE.responseUnmaskable,
            body: POLICY_TEXT.masksResponses(svc, error.reason),
            withheld: true
          };
        }
        return { ...x, replyError: error instanceof McpReplyError ? error.reason : "reply interrupted" };
      }
      const rpcError = replyError(x);
      if (rpcError) x.modernError = isModernJsonRpcError(status, rpcError.code);
      return x;
    } catch (error) {
      const isPrivate = error instanceof Error && error.message === PRIVATE_ADDRESS_REFUSED_MESSAGE;
      return isPrivate
        ? {
            ...base,
            decision: DECISION.blocked,
            status: 403,
            code: EXCHANGE_CODE.privateDestination,
            forwardError: error
          }
        : {
            ...base,
            decision: DECISION.error,
            status: 502,
            code: EXCHANGE_CODE.upstreamUnreachable,
            forwardError: error
          };
    } finally {
      res?.destroy();
      recordManagedMcpCallsInFlight(-1);
    }
  });
  if (!slot) return refuse(EXCHANGE_CODE.busy, "", 503, DECISION.error);
  return finish(slot.value);
};

// What a failed exchange was, for the log: enough to tell a server error from a timeout, a TLS failure or a refusal.
// Never a body or a header.
export const failureOf = (x: TMcpExchange) => {
  const rpc = replyError(x);
  let errorClass = "";
  if (x.hookRefusal) errorClass = "refused by the MCP gateway";
  else if (x.upstreamAuth) errorClass = "credential refused";
  else if (x.code && x.code !== EXCHANGE_CODE.upstreamUnreachable) errorClass = "refused";
  else if (x.forwardError) {
    const error = x.forwardError as { name?: string; code?: string };
    if (error.name === "SafeStreamConnectTimeoutError" || error.name === "TimeoutError") errorClass = "timeout";
    else if (error.name === "AbortError") errorClass = "canceled";
    else if (error.name === "McpDnsUnavailableError" || error.code === "ENOTFOUND") errorClass = "dns";
    else if (typeof error.code === "string" && error.code.startsWith("ERR_TLS")) errorClass = "tls";
    else errorClass = "connection";
  } else if (x.replyError) errorClass = x.replyError;
  else if (x.status < 200 || x.status >= 300) errorClass = "http status";
  else if (!x.reply) errorClass = "no reply";
  else if (rpc) errorClass = "json-rpc error";
  return `[status=${x.status}]${x.code ? ` [code=${x.code}]` : ""}${rpc ? ` [rpcCode=${rpc.code}]` : ""}${errorClass ? ` [errorClass=${errorClass}]` : ""}`;
};
