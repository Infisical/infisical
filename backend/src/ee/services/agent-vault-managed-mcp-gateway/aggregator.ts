import { logger } from "@app/lib/logger";

import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import { AgentVaultMcpTransport, AgentVaultServiceType } from "../agent-vault/agent-vault-enums";
import { AGENT_VAULT_MCP_GATEWAY_TOOL_SERVICE_TYPES } from "../agent-vault/agent-vault-service-type-fns";
import {
  countsAsBrokered,
  DECISION,
  EXCHANGE_CODE,
  failureOf,
  newOutboundId,
  reachedServer,
  recordSessionLogRow,
  replyError,
  TMcpCallContext,
  TMcpExchange
} from "./exchange";
import { callPostgresTool, describePostgresTool, POSTGRES_QUERY_TOOL, TPostgresCallDeps } from "./executors/postgres";
import { mcpHookRefusalReply } from "./hooks";
import {
  eachArrayElement,
  eachObjectMember,
  isJsonObject,
  rawObjectMembers,
  jsonRpcErrorBody,
  jsonRpcResultBody,
  jsonString,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_PROXY_REFUSED,
  MCP_ERA_MODERN,
  MCP_HEADER_MISMATCH,
  MCP_METHOD_TOOLS_CALL,
  toolErrorResult
} from "./jsonrpc";
import { hasRoomForReply, KEEPALIVE_MS, McpResponse, TMcpRequest } from "./mcp-request";
import { MCP_LIMITS, TMcpCallSlots, TMcpRateWindows } from "./protection";
import { MCP_TEXT } from "./texts";
import {
  detachedTool,
  MCP_PREFIXED_TOOL_PATTERN,
  MCP_TOOL_SEPARATOR,
  paramHeadersFor,
  parseUpstreamTool,
  prefixedToolJson,
  TMcpTool,
  usableServiceName
} from "./tool-schema-fns";
import { requestUpstream } from "./upstream";
import { TMcpVersionMemo } from "./version-memo";

const MCP_META_PARAM = "_meta";
const MCP_NAME_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/;
const TOOLS_WARN_ABOVE = 256;
const HEALTHY_TTL_MS = 300_000;

export type TAggregatorDeps = {
  versionMemo: TMcpVersionMemo;
  callSlots: TMcpCallSlots;
  rateWindows: TMcpRateWindows;
  usage: { recordToolCall: (orgId: string) => void };
  dbLimits?: TPostgresCallDeps["dbLimits"];
};

// A PostgreSQL or CockroachDB service, which the gateway serves as one query tool it runs itself rather than as an
// MCP server's tools.
const isDatabaseService = (svc: TResolvedService) =>
  (AGENT_VAULT_MCP_GATEWAY_TOOL_SERVICE_TYPES as string[]).includes(svc.type);

const byName = (a: { name: string }, b: { name: string }) => {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
};

const truncateName = (name: string) =>
  name.length > MCP_LIMITS.maxLoggedName ? `${name.slice(0, MCP_LIMITS.maxLoggedName)}...[truncated]` : name;

// The session's services the gateway serves. Duplicates, by id or name, keep the first.
export const endpointServices = (services: TResolvedService[]) => {
  const usable: TResolvedService[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  services.forEach((svc) => {
    if ((svc.type !== AgentVaultServiceType.Mcp && !isDatabaseService(svc)) || seenIds.has(svc.id)) return;
    seenIds.add(svc.id);
    if (!usableServiceName(svc.name) || seenNames.has(svc.name)) return;
    if (isDatabaseService(svc) ? !svc.native : svc.mcp?.transport !== AgentVaultMcpTransport.StreamableHttp) return;
    seenNames.add(svc.name);
    usable.push(svc);
  });
  usable.sort(byName);
  return { usable };
};

// A service whose credential Infisical left out because someone still has to set it up.
const credentialPending = (svc: TResolvedService) =>
  svc.personalValuesMissing || Boolean(svc.credentialNotConnected) || Boolean(svc.credentialRemoved);

// The member's own part of the credential is what's missing, so connecting their account is all it takes.
const memberNotConnected = (svc: TResolvedService) =>
  svc.personalValuesMissing && !svc.credentialNotConnected && !svc.credentialRemoved;

// Which org, project and MCP gateway a warning is about, since the lines are logged outside the request's own.
const callTags = (call: TMcpCallContext) =>
  `[orgId=${call.gateway.orgId}] [projectId=${call.gateway.projectId}] [mcpGatewayId=${call.gateway.id}]`;

type TListOutcome =
  | "ok"
  | "failed"
  | "busy"
  | "login-missing"
  | "reconnect"
  | "admin-broken"
  | "session-ended"
  | "refused";

// What one upstream exchange says about the service, apart from a usable reply.
const classifyExchange = (x: TMcpExchange, svc: TResolvedService): { outcome: TListOutcome; message?: string } => {
  if (x.code === EXCHANGE_CODE.sessionInvalid) return { outcome: "session-ended" };
  // This pod had no room to ask the server, which says nothing about the server.
  if (x.code === EXCHANGE_CODE.busy) return { outcome: "busy" };
  if (x.code === EXCHANGE_CODE.freeLimitReached || x.code === EXCHANGE_CODE.blockedInInfisical) {
    return { outcome: "refused", message: x.body };
  }
  if (x.upstreamAuth) {
    if (svc.memberProvided && x.upstreamAuth.kind !== "unavailable") {
      return { outcome: "reconnect", message: x.upstreamAuth.message };
    }
    if (x.upstreamAuth.kind === "unavailable") return { outcome: "failed", message: x.upstreamAuth.message };
    return { outcome: "admin-broken", message: x.upstreamAuth.message };
  }
  if (x.code === EXCHANGE_CODE.policyBlocked && svc.personalValuesMissing) return { outcome: "login-missing" };
  if (x.code === EXCHANGE_CODE.policyBlocked && (svc.credentialNotConnected || svc.credentialRemoved)) {
    return { outcome: "admin-broken" };
  }
  if (
    x.hookRefusal ||
    x.forwardError ||
    x.replyError ||
    x.decision === DECISION.blocked ||
    x.decision === DECISION.error
  ) {
    return { outcome: "failed" };
  }
  if (x.status < 200 || x.status >= 300 || !x.reply) return { outcome: "failed" };
  return { outcome: "ok" };
};

type TServiceListing = {
  svc: TResolvedService;
  outcome: TListOutcome;
  message?: string;
  tools: TMcpTool[];
  toolBytes: number;
  // Some of the server's tools were left out at a size cap.
  truncated?: boolean;
};

const failedListing = (call: TMcpCallContext, svc: TResolvedService, why: string): TServiceListing => {
  logger.warn(
    `agentVaultManagedMcp: couldn't list the MCP server's tools, so they are left out of this listing [serviceId=${svc.id}] ${callTags(call)} ${why}`
  );
  return { svc, outcome: "failed", tools: [], toolBytes: 0 };
};

// The bytes of tools every service of one tools/list has kept so far, so the merged list's cap holds while the
// listings run rather than after all of them are in memory.
type TListByteBudget = { bytes: number };

// Asks one service's server for its tools, every page, within one server's time. Nothing is kept: every listing asks
// again, and it ends with the request that wanted it.
const listService = async (
  deps: TAggregatorDeps,
  req: TMcpRequest,
  svc: TResolvedService,
  signal: AbortSignal,
  budget: TListByteBudget = { bytes: 0 }
): Promise<TServiceListing> => {
  if (credentialPending(svc)) {
    return { svc, outcome: memberNotConnected(svc) ? "login-missing" : "admin-broken", tools: [], toolBytes: 0 };
  }
  const call = req.call!;
  const listSignal = AbortSignal.any([signal, AbortSignal.timeout(MCP_LIMITS.listPerServerMs)]);
  const allowed = svc.allowedTools ? new Set(svc.allowedTools) : null;
  const tools = new Map<string, TMcpTool>();
  const cursors = new Set<string>();
  let cursor = "";
  let entries = 0;
  let badNames = 0;
  let toolBytes = 0;
  let overBytes = false;
  let overTools = false;
  let overPages = false;
  const keepTool = (raw: string) => {
    if (entries >= MCP_LIMITS.maxToolsPerServer) {
      overTools = true;
      return false;
    }
    entries += 1;
    const parsed = parseUpstreamTool(svc, raw);
    if (parsed.badName) badNames += 1;
    const { tool } = parsed;
    // The rules may have narrowed since the request arrived.
    if (tool && (!allowed || allowed.has(tool.name)) && !tools.has(tool.name)) {
      const bytes = Buffer.byteLength(raw);
      if (toolBytes + bytes > MCP_LIMITS.upstreamReplyBytes || budget.bytes + bytes > MCP_LIMITS.mergedToolListBytes) {
        overBytes = true;
        return false;
      }
      toolBytes += bytes;
      // eslint-disable-next-line no-param-reassign
      budget.bytes += bytes;
      // What is kept is a copy: a slice of the page would keep the whole page, up to 2 MiB, alive with it.
      tools.set(tool.name, detachedTool(tool));
    }
    return true;
  };

  for (let page = 0; page < MCP_LIMITS.maxListPages; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const x = await requestUpstream(
      call,
      deps.versionMemo,
      svc,
      {
        id: newOutboundId(),
        method: "tools/list",
        params: cursor ? { cursor: JSON.stringify(cursor) } : {}
      },
      { limit: MCP_LIMITS.upstreamReplyBytes, signal: listSignal }
    );
    const { outcome, message } = classifyExchange(x, svc);
    if (outcome !== "ok") {
      return outcome === "failed"
        ? failedListing(call, svc, failureOf(x))
        : { svc, outcome, message, tools: [], toolBytes: 0 };
    }
    // Not the server's message: it controls that text, and it can echo the credential sent to it.
    if (replyError(x)) return failedListing(call, svc, failureOf(x));

    const result = x.reply!.get("result") ?? "null";
    const members = result.trim() === "null" ? new Map<string, string>() : rawObjectMembers(result);
    if (!members) return failedListing(call, svc, "[errorClass=unreadable result]");
    const rawTools = members.get("tools");
    const rawCursor = members.get("nextCursor");
    // Measured as sent, quotes aside, so an overlong cursor is never decoded.
    const nextCursor =
      rawCursor !== undefined && rawCursor.length <= MCP_LIMITS.maxListCursor + 2 ? (jsonString(rawCursor) ?? "") : "";
    if (rawTools !== undefined && rawTools.trim() !== "null") {
      const isArray = eachArrayElement(rawTools, keepTool);
      if (!isArray) return failedListing(call, svc, "[errorClass=unreadable result]");
    }
    if (overBytes || overTools || !nextCursor || cursors.has(nextCursor)) break;
    // More pages are left, so whatever stops here leaves tools out.
    if (entries >= MCP_LIMITS.maxToolsPerServer) {
      overTools = true;
      break;
    }
    if (page === MCP_LIMITS.maxListPages - 1) {
      overPages = true;
      break;
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  if (badNames > 0) {
    logger.warn(
      `agentVaultManagedMcp: left out tools whose prefixed names are longer than 128 characters or use characters MCP clients don't accept [serviceId=${svc.id}] ${callTags(call)} [tools=${badNames}]`
    );
  }
  if (overBytes) {
    logger.warn(
      `agentVaultManagedMcp: left out some of an MCP server's tools past the tool list's size cap [serviceId=${svc.id}] ${callTags(call)}`
    );
  }
  if (overTools) {
    logger.warn(
      `agentVaultManagedMcp: left out an MCP server's tools past ${MCP_LIMITS.maxToolsPerServer} tools [serviceId=${svc.id}] ${callTags(call)}`
    );
  }
  if (overPages) {
    logger.warn(
      `agentVaultManagedMcp: left out an MCP server's tools past ${MCP_LIMITS.maxListPages} pages of its tool list [serviceId=${svc.id}] ${callTags(call)}`
    );
  }
  const sorted = [...tools.values()].sort(byName);
  return { svc, outcome: "ok", tools: sorted, toolBytes, truncated: overBytes || overTools || overPages };
};

// Every usable service, a few at a time per request, within an overall deadline. A service not reached by then counts
// as timed out.
const listAll = async (deps: TAggregatorDeps, req: TMcpRequest, services: TResolvedService[]) => {
  const overall = AbortSignal.any([req.call!.signal, AbortSignal.timeout(MCP_LIMITS.listOverallMs)]);
  const out: TServiceListing[] = new Array<TServiceListing>(services.length);
  const budget: TListByteBudget = { bytes: 0 };
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= services.length) return;
      if (overall.aborted) {
        out[i] = failedListing(req.call!, services[i], "[errorClass=no listing slot in time]");
      } else {
        // eslint-disable-next-line no-await-in-loop
        const listed = await deps.callSlots.runInListingShare(req.call!.auth.resolved.sessionId, async () =>
          // The deadline may have passed, or the app left, while this waited for its turn.
          overall.aborted
            ? failedListing(req.call!, services[i], "[errorClass=no listing slot in time]")
            : listService(deps, req, services[i], overall, budget)
        );
        out[i] = listed?.value ?? failedListing(req.call!, services[i], "[errorClass=no listing slot in time]");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MCP_LIMITS.listFanOut, services.length) }, worker));
  return out;
};

// The session log row for a call the gateway refused itself, which no upstream request records.
export const recordInbound = (req: TMcpRequest, svc: TResolvedService | null, name: string, decision: string) => {
  const { call } = req;
  if (!call) return;
  if (svc && isDatabaseService(svc) && svc.native) {
    recordSessionLogRow(call, {
      ts: new Date().toISOString(),
      method: svc.type.toUpperCase(),
      host: svc.native.host,
      port: String(svc.native.port),
      path: "",
      status: 0,
      decision,
      service: svc.name,
      accessBundle: svc.accessBundleName,
      serviceType: svc.type
    });
    return;
  }
  let url = new URL(req.resource);
  let tool = name;
  if (svc?.mcp) {
    url = new URL(svc.mcp.serverUrl);
    tool = name.startsWith(`${svc.name}${MCP_TOOL_SEPARATOR}`) ? name.slice(svc.name.length + 2) : name;
  }
  recordSessionLogRow(call, {
    ts: new Date().toISOString(),
    method: "POST",
    host: url.hostname.toLowerCase(),
    port: url.port || "443",
    path: url.pathname || "/",
    status: 200,
    decision,
    service: svc?.name ?? null,
    accessBundle: svc?.accessBundleName ?? null,
    serviceType: "mcp",
    mcp: MCP_NAME_PATTERN.test(tool)
      ? { calls: [{ method: MCP_METHOD_TOOLS_CALL, tool }], parsed: true }
      : { calls: [], parsed: false }
  });
};

// The 401 that makes an app sign in again, for a session Infisical ended part way through the request.
export const writeSessionEnded = (req: TMcpRequest, res: McpResponse, metadataUrl: string) => {
  req.log.decision = DECISION.blocked;
  req.log.status = 401;
  req.log.refusal = "revoked";
  res.error(401, null, -32600, MCP_TEXT.tokenEnded, {
    "www-authenticate": `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`
  });
};

export const serveToolsList = async (
  deps: TAggregatorDeps,
  req: TMcpRequest,
  res: McpResponse,
  metadataUrl: string
) => {
  if (req.msg.params?.has("cursor")) {
    res.error(200, req.msg.id, JSONRPC_INVALID_PARAMS, MCP_TEXT.noCursor);
    return;
  }
  if (req.refusal || !req.call) {
    req.log.decision = DECISION.blocked;
    res.error(200, req.msg.id, JSONRPC_PROXY_REFUSED, req.refusal ?? MCP_TEXT.busy);
    return;
  }
  const { call } = req;
  // A listing has no side effects, so the app can simply ask again.
  if (!(await deps.rateWindows.toolLists(call.auth.resolved.sessionId))) {
    req.log.status = 429;
    req.log.refusal = "rate-limited";
    res.error(429, req.msg.id, -32603, MCP_TEXT.rateLimited, { "retry-after": "60" });
    return;
  }
  const slot = await deps.callSlots.claimListing(call.gateway.rootOrgId, call.auth.resolved.sessionId);
  if (slot === "org-full" || slot === "sign-in-full") {
    req.log.status = 503;
    req.log.refusal = "busy";
    res.busy();
    return;
  }
  try {
    const { usable } = endpointServices(call.auth.resolved.services);
    const mcpListings = await listAll(
      deps,
      req,
      usable.filter((svc) => !isDatabaseService(svc))
    );
    // A database's tool comes from the service alone, in the services' order with the servers' tools. One the member
    // can't use yet is left out like an MCP service's.
    const listingById = new Map(mcpListings.map((listing) => [listing.svc.id, listing]));
    const listings = usable.map((svc): TServiceListing => {
      if (!isDatabaseService(svc)) return listingById.get(svc.id)!;
      if (credentialPending(svc)) {
        return { svc, outcome: memberNotConnected(svc) ? "login-missing" : "admin-broken", tools: [], toolBytes: 0 };
      }
      return { svc, outcome: "ok", tools: [describePostgresTool(svc)], toolBytes: 0 };
    });
    const tools: string[] = [];
    let degraded = false;
    let skippedBusy = false;
    let bytes = 0;
    for (const listing of listings) {
      if (listing.outcome === "session-ended") {
        writeSessionEnded(req, res, metadataUrl);
        return;
      }
      if (listing.outcome === "refused") {
        req.log.decision = DECISION.blocked;
        res.error(200, req.msg.id, JSONRPC_PROXY_REFUSED, listing.message ?? MCP_TEXT.busy);
        return;
      }
      if (listing.outcome === "ok") {
        if (listing.truncated) degraded = true;
        const svcTools = listing.tools
          .filter((tool) => !listing.svc.allowedTools || listing.svc.allowedTools.includes(tool.name))
          .map((tool) => prefixedToolJson(listing.svc.name, tool));
        const svcBytes = svcTools.reduce((sum, tool) => sum + Buffer.byteLength(tool), 0);
        // Past the merged list's cap a service's tools are left out rather than the whole list refused, which would
        // refuse the same list on every try.
        if (bytes + svcBytes > MCP_LIMITS.mergedToolListBytes) {
          degraded = true;
          logger.warn(
            `agentVaultManagedMcp: left out an MCP server's tools past the merged tool list's 4 MiB [serviceId=${listing.svc.id}] ${callTags(call)}`
          );
        } else {
          bytes += svcBytes;
          tools.push(...svcTools);
        }
      } else if (listing.outcome === "failed") {
        degraded = true;
      } else if (listing.outcome === "busy") {
        degraded = true;
        skippedBusy = true;
      } else if (listing.outcome === "reconnect") {
        // Only the server's answer says the member has to reconnect, so the app is told to ask again soon.
        degraded = true;
      } else if (listing.outcome === "admin-broken") {
        logger.warn(
          `agentVaultManagedMcp: an MCP service's credential needs an admin, so its tools are left out [serviceId=${listing.svc.id}] ${callTags(call)}`
        );
      }
    }
    // An empty list would read as a session with no tools to an app that can't see the list is incomplete.
    if (skippedBusy && tools.length === 0) {
      req.log.status = 503;
      req.log.refusal = "busy";
      res.busy();
      return;
    }
    if (tools.length > TOOLS_WARN_ABOVE) {
      logger.warn(
        `agentVaultManagedMcp: a session offers more tools than some MCP clients use [sessionId=${call.auth.resolved.sessionId}] ${callTags(call)} [tools=${tools.length}]`
      );
    }
    const modern =
      req.era === MCP_ERA_MODERN
        ? `,"resultType":"complete","ttlMs":${degraded ? 0 : HEALTHY_TTL_MS},"cacheScope":"private"`
        : "";
    const body = jsonRpcResultBody(req.msg.id, `{"tools":[${tools.join(",")}]${modern}}`);
    if (!hasRoomForReply(Buffer.byteLength(body))) {
      req.log.status = 503;
      req.log.refusal = "busy";
      res.busy();
      return;
    }
    req.log.decision = DECISION.brokered;
    res.json(200, body);
  } finally {
    void res.whenSent().then(() => slot.release());
  }
};

// The client's progress token when it is one the specification allows, a string or an integer, and short.
const clientProgressToken = (raw: string | undefined) => {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    const token = jsonString(trimmed);
    return token !== null && token.length <= MCP_LIMITS.maxProgressTokenLength ? trimmed : null;
  }
  return /^-?(0|[1-9][0-9]{0,18})$/.test(trimmed) ? trimmed : null;
};

// The server's progress note, if it is for this call, with the client's own token put back.
const clientProgressNotification = (rawParams: string, ours: string, theirs: string) => {
  const members: string[] = [];
  let matched = false;
  const isObject = eachObjectMember(rawParams, (key, value) => {
    if (key === "progressToken") {
      matched = jsonString(value) === ours;
      members.push(`"progressToken":${theirs}`);
    } else {
      members.push(`${JSON.stringify(key)}:${value}`);
    }
    return true;
  });
  if (!isObject || !matched) return null;
  return `{"jsonrpc":"2.0","method":"notifications/progress","params":{${members.join(",")}}}`;
};

// A refusal the gateway or the hook made, put on the client's own id.
const hookReplyBody = (id: string | null, x: TMcpExchange) => {
  const body = JSON.stringify(mcpHookRefusalReply(x.hookRefusal!, { id: null, method: MCP_METHOD_TOOLS_CALL }));
  // A function replacer: a string one would expand $&, $' and $$ in the app's own id.
  return body.replace(`"id":null`, () => `"id":${id ?? "null"}`);
};

type TCallReply = { body: string } | "session-ended" | "busy" | "rate-limited";

// One upstream exchange as the app's answer, with its own id.
const callReply = (req: TMcpRequest, svc: TResolvedService, x: TMcpExchange): TCallReply => {
  const { id } = req.msg;
  const toolError = (decision: string, text: string) => {
    req.log.decision = decision;
    return { body: jsonRpcResultBody(id, toolErrorResult(text)) };
  };
  if (x.code === EXCHANGE_CODE.busy) return "busy";
  if (x.code === EXCHANGE_CODE.rateLimited) return "rate-limited";
  const { outcome, message } = classifyExchange(x, svc);
  // The server refused the credential, so the call's own row records it as sent; this one records the refusal.
  if (x.upstreamAuth && (outcome === "reconnect" || outcome === "admin-broken")) {
    recordInbound(req, svc, req.log.tool ?? "", DECISION.blocked);
  }
  switch (outcome) {
    case "session-ended":
      return "session-ended";
    case "refused":
      return toolError(DECISION.blocked, message ?? MCP_TEXT.busy);
    case "reconnect":
      return toolError(DECISION.blocked, message || MCP_TEXT.reconnect(svc));
    case "admin-broken":
      return toolError(DECISION.blocked, message || MCP_TEXT.adminSetup(svc));
    case "login-missing":
      return toolError(DECISION.blocked, MCP_TEXT.connect(svc));
    default:
      break;
  }
  if (x.hookRefusal) {
    req.log.decision = x.hookRefusal.decision;
    return { body: hookReplyBody(id, x) };
  }
  if (x.code === EXCHANGE_CODE.policyBlocked || x.code === EXCHANGE_CODE.privateDestination) {
    return toolError(DECISION.blocked, x.body || MCP_TEXT.unreachable(svc));
  }
  if (x.code === EXCHANGE_CODE.responseUnmaskable) {
    return toolError(DECISION.blocked, MCP_TEXT.withheldReply(x.body ?? ""));
  }
  if (x.forwardError || x.replyError || !x.reply || x.status >= 500) {
    // The real cause goes to the log and the request metric; the app gets one generic answer whatever the server did.
    logger.warn(
      `agentVaultManagedMcp: an MCP tool call failed upstream [serviceId=${svc.id}] ${callTags(req.call!)} ${failureOf(x)}`
    );
    req.log.refusal = x.forwardError ? "upstream-unreachable" : "upstream-protocol";
    return toolError(DECISION.error, MCP_TEXT.unreachable(svc));
  }
  req.log.decision = DECISION.brokered;
  const rpcError = replyError(x);
  if (rpcError) return { body: jsonRpcErrorBody(id, rpcError.code, rpcError.message) };
  const result = x.reply.get("result") ?? "null";
  const resultType = isJsonObject(result) ? jsonString(rawObjectMembers(result)?.get("resultType")) : null;
  if (resultType === "input_required") return toolError(DECISION.blocked, MCP_TEXT.inputRequired);
  return { body: jsonRpcResultBody(id, result) };
};

const callTool = async (
  deps: TAggregatorDeps,
  req: TMcpRequest,
  res: McpResponse,
  svc: TResolvedService,
  tool: string,
  rawArguments: string | undefined,
  metadataUrl: string
) => {
  const call = req.call!;
  const params: Record<string, string> = { name: JSON.stringify(tool) };
  if (rawArguments !== undefined && rawArguments.trim() !== "null") params.arguments = rawArguments;
  const meta: string[] = [];
  const theirs = clientProgressToken(req.msg.meta?.get("progressToken"));
  const ours = theirs ? newOutboundId("avp") : "";
  if (theirs) meta.push(`"progressToken":${JSON.stringify(ours)}`);
  const traceparent = jsonString(req.msg.meta?.get("traceparent"));
  if (traceparent && traceparent.length <= MCP_LIMITS.maxTraceparentLength && /^[\x20-\x7e]*$/.test(traceparent)) {
    meta.push(`"traceparent":${JSON.stringify(traceparent)}`);
  }
  if (meta.length) params[MCP_META_PARAM] = `{${meta.join(",")}}`;

  // Progress is passed on once the app accepts an event stream; so are keepalives while a call runs long, which an
  // idle load balancer would otherwise cut. Neither extends the call.
  const onProgress =
    req.acceptsSse && theirs
      ? (rawParams: string) => {
          if (rawParams.length > MCP_LIMITS.maxProgressBytes) return;
          // A slow app must not make the pod hold a server's progress for it. Progress is informational, so it is
          // dropped, as the CLI drops it when its queue is full; the result is always sent.
          if (res.backlogBytes > MCP_LIMITS.maxProgressBacklogBytes) return;
          const note = clientProgressNotification(rawParams, ours, theirs);
          if (note) res.event(note);
        }
      : undefined;
  const keepAlive = req.acceptsSse ? setInterval(() => res.comment(), KEEPALIVE_MS) : null;

  // One deadline for the app's call, shared by every attempt below, so a retry in the other protocol version or with
  // the server's headers never gets a fresh five minutes.
  const deadline = AbortSignal.any([call.signal, AbortSignal.timeout(MCP_LIMITS.callTimeoutMs)]);
  try {
    const msg = { id: newOutboundId(), method: MCP_METHOD_TOOLS_CALL, params, name: tool };
    let x = await requestUpstream(call, deps.versionMemo, svc, msg, {
      limit: MCP_LIMITS.upstreamReplyBytes,
      onProgress,
      signal: deadline
    });
    // The call goes without Mcp-Param headers, since nothing keeps tool schemas. A server that wants them refuses before
    // it runs the tool, so the service is listed for them and the call sent once more.
    const rpcError = replyError(x);
    if (rpcError?.code === MCP_HEADER_MISMATCH && reachedServer(x)) {
      const listing = await listService(deps, req, svc, deadline);
      const headers =
        listing.outcome === "ok"
          ? paramHeadersFor(
              listing.tools.find((candidate) => candidate.name === tool),
              rawArguments,
              svc.substitutions
            )
          : null;
      if (headers && Object.keys(headers).length) {
        x = await requestUpstream(
          call,
          deps.versionMemo,
          svc,
          { ...msg, id: newOutboundId(), paramHeaders: headers },
          { limit: MCP_LIMITS.upstreamReplyBytes, onProgress, signal: deadline }
        );
      }
    }
    // Once per app call, and only when what came back is the call.
    if (x.method === MCP_METHOD_TOOLS_CALL && countsAsBrokered(x)) deps.usage.recordToolCall(call.gateway.rootOrgId);

    if (call.signal.aborted) {
      req.log.decision = DECISION.error;
      req.log.reason = "the client left before the reply";
      return;
    }
    const reply = callReply(req, svc, x);
    if (reply === "session-ended") {
      if (res.isStreaming) res.json(200, jsonRpcResultBody(req.msg.id, toolErrorResult(MCP_TEXT.signInEnded)));
      else writeSessionEnded(req, res, metadataUrl);
      return;
    }
    if (reply === "busy") {
      req.log.refusal = "busy";
      if (res.isStreaming) res.json(200, jsonRpcResultBody(req.msg.id, toolErrorResult(MCP_TEXT.busy)));
      else res.busy();
      return;
    }
    if (reply === "rate-limited") {
      req.log.refusal = "rate-limited";
      res.json(200, jsonRpcResultBody(req.msg.id, toolErrorResult(MCP_TEXT.rateLimited)));
      return;
    }
    res.json(200, reply.body);
  } finally {
    if (keepAlive) clearInterval(keepAlive);
  }
};

// Sends the call straight to its server: no tool list is kept to check it against, so the server answers for a tool it
// doesn't have. Only what the gateway decides itself is answered here.
export const serveToolsCall = async (
  deps: TAggregatorDeps,
  req: TMcpRequest,
  res: McpResponse,
  metadataUrl: string
) => {
  const name = jsonString(req.msg.params?.get("name"));
  if (!name) {
    res.error(200, req.msg.id, JSONRPC_INVALID_PARAMS, MCP_TEXT.callNeedsName);
    return;
  }
  req.log.tool = name;
  const usable = req.call ? endpointServices(req.call.auth.resolved.services).usable : [];
  const split = name.indexOf(MCP_TOOL_SEPARATOR);
  const serviceName = split >= 0 ? name.slice(0, split) : name;
  const tool = split >= 0 ? name.slice(split + MCP_TOOL_SEPARATOR.length) : "";
  // A name no listing could have offered is unknown without asking the server.
  const svc =
    split >= 0 && tool && MCP_PREFIXED_TOOL_PATTERN.test(name)
      ? (usable.find((candidate) => candidate.name === serviceName) ?? null)
      : null;

  const toolRefusal = (text: string) => {
    req.log.decision = DECISION.blocked;
    recordInbound(req, svc, name, DECISION.blocked);
    res.json(200, jsonRpcResultBody(req.msg.id, toolErrorResult(text)));
  };

  const rawArguments = req.msg.params?.get("arguments");
  if (rawArguments !== undefined && !isJsonObject(rawArguments) && rawArguments.trim() !== "null") {
    req.log.decision = DECISION.blocked;
    recordInbound(req, svc, name, DECISION.blocked);
    res.error(200, req.msg.id, JSONRPC_INVALID_PARAMS, MCP_TEXT.argumentsObject);
    return;
  }
  if (req.refusal || !req.call) {
    toolRefusal(req.refusal ?? MCP_TEXT.busy);
    return;
  }
  // A service the member can't use yet is answered like one that doesn't exist: the app only ever learns of services
  // the member can use, never which others the org has, from names it guesses. A database has one tool.
  if (!svc || credentialPending(svc) || (isDatabaseService(svc) && tool !== POSTGRES_QUERY_TOOL)) {
    req.log.decision = DECISION.blocked;
    recordInbound(req, svc, name, DECISION.blocked);
    res.error(200, req.msg.id, JSONRPC_INVALID_PARAMS, MCP_TEXT.unknownTool(truncateName(name)));
    return;
  }
  req.log.service = svc.name;

  // The listing already hides the tool, but the app may still offer it from a list it read before the restriction.
  if (!isDatabaseService(svc) && svc.allowedTools && !svc.allowedTools.includes(tool)) {
    toolRefusal(MCP_TEXT.unlistedTool(truncateName(tool), svc.name));
    return;
  }

  // Checked before the call is sent, never after: once the server has run the tool its result is always written, since
  // a "busy" answer then would get the app to run it again.
  if (!hasRoomForReply(MCP_LIMITS.upstreamReplyBytes)) {
    req.log.status = 503;
    req.log.refusal = "busy";
    res.busy();
    return;
  }
  const slots = await deps.callSlots.claimToolCall(req.call.gateway.rootOrgId, req.call.auth.resolved.sessionId);
  if (slots === "sign-in-full") {
    toolRefusal(MCP_TEXT.tooManyCalls);
    return;
  }
  if (slots === "org-full") {
    req.log.status = 503;
    req.log.refusal = "busy";
    res.busy();
    return;
  }
  try {
    if (isDatabaseService(svc)) await callPostgresTool(deps, req, res, svc, rawArguments);
    else await callTool(deps, req, res, svc, tool, rawArguments, metadataUrl);
  } finally {
    void res.whenSent().then(() => slots.release());
  }
};
