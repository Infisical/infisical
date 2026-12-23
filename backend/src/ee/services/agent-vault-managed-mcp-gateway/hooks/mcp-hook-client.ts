import { LookupAddress } from "node:dns";
import http from "node:http";
import { isIP } from "node:net";

import dns from "node:dns/promises";
import { v7 as uuidv7 } from "uuid";

import { createKeyedConcurrencyLimiter } from "@app/lib/concurrency/concurrency-limiter";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { getIpRange } from "@app/lib/ip/ipRange";
import { logger } from "@app/lib/logger";
import { openSafeHttpsStream, SafeStreamConnectTimeoutError } from "@app/lib/validator/safe-request";

import { TResolvedServiceHook } from "../../agent-vault-proxy/agent-vault-proxy-types";
import { MCP_LIMITS } from "../protection";
import {
  buildConnectionHookPayload,
  buildMcpHookPayload,
  encodeMcpHookPayload,
  foldCase,
  signMcpHook,
  TMcpHookConnectionRequest,
  TMcpHookRequest
} from "./mcp-hook-payload";

// Covers the whole call once it has a slot: DNS, connect, and the hook's answer, headers and body.
export const MCP_HOOK_TIMEOUT_MS = 3_000;
export const MCP_HOOK_MAX_ANSWER = 64 * 1024;
const MAX_HOOK_MESSAGE = 2 * 1024;
const MAX_HOOK_REASON = 512;
const HOOK_SLOT_WAIT_MS = 500;

export const MCP_HOOK_DENIED_MESSAGE = "Your organization's hook refused this request.";
export const MCP_HOOK_FAILED_MESSAGE =
  "The hook server for this service didn't give a usable answer, so the request was not sent.";
// What a refused database connection says instead (hook.go), with the hook's own message cut shorter, as the CLI does.
export const MCP_HOOK_DENIED_CONNECTION_MESSAGE = "Your organization's hook refused this connection.";
export const MCP_HOOK_FAILED_CONNECTION_MESSAGE =
  "The hook server for this service didn't give a usable answer, so the connection was not opened.";
const MAX_HOOK_CONNECTION_MESSAGE = 1024;
// Outside the range JSON-RPC and MCP reserve, as the CLI answers a hook refusal of anything but a tool call.
export const JSONRPC_HOOK_REFUSED = -31000;

const HOOK_ALLOW = "allow";
const HOOK_DENY = "deny";
const HOOK_FAILED = "failed";

const HookCause = {
  Timeout: "timeout",
  Unreachable: "unreachable",
  Redirect: "redirect",
  TooLarge: "too_large",
  InvalidJson: "invalid_json",
  BadDecision: "bad_decision",
  BrokenConfig: "broken_config",
  Busy: "busy"
} as const;

// The same object the CLI's session log records for a refusal: never a header or body of the request.
export type TMcpHookSessionLogEntry = {
  decision: "deny" | "failed";
  reason?: string;
  cause?: string;
  durationMs: number;
  deliveryId?: string;
};

export type TMcpHookRefusal = {
  code: "hook-denied" | "hook-failed";
  // For the app (and the model behind it): the hook's own message on a deny.
  message: string;
  // The session log decision the CLI records.
  decision: "blocked" | "error";
};

export type TMcpHookDecision =
  | { allowed: true; logFields?: Record<string, unknown> }
  | {
      allowed: false;
      refusal: TMcpHookRefusal;
      logFields: Record<string, unknown>;
      sessionLogHook: TMcpHookSessionLogEntry;
    };

export type TAskMcpHookInput = {
  hook: TResolvedServiceHook;
  // An MCP request, or a database connection about to be opened for one query.
  payload: TMcpHookRequest | TMcpHookConnectionRequest;
  signal: AbortSignal;
  orgId: string;
  // The gateway's bounded resolver for outbound calls; dns.lookup without one.
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
};

type TAskResult = {
  decision: typeof HOOK_ALLOW | typeof HOOK_DENY | typeof HOOK_FAILED;
  reason?: string;
  message?: string;
  cause?: string;
  // Why the call failed, in words that never hold the hook's URL, signature or payload.
  error?: string;
  origin?: string;
};

type TOutcome = Required<TAskResult> & { deliveryId: string; durationMs: number };

const HOOK_CALLS_PER_POD = 256;

const hookCallLimiter = createKeyedConcurrencyLimiter({
  globalLimit: HOOK_CALLS_PER_POD,
  perKeyLimit: 32,
  maxWaitMs: HOOK_SLOT_WAIT_MS,
  maxQueueDepth: 256,
  maxTrackedKeys: 10_000,
  maxTotalInFlight: 1024
});

// Control and invisible characters are dropped, line breaks become spaces, and the text is cut on a character
// boundary, so a hook's words can't forge log lines or hide text from whoever reads them.
export const cleanHookText = (text: string, limit: number) => {
  let out = "";
  let bytes = 0;
  for (const char of text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")) {
    let next = char;
    if (/[\n\r\t\u2028\u2029]/.test(char)) next = " ";
    else if (/[\p{Cc}\p{Cf}]/u.test(char)) continue;
    const size = Buffer.byteLength(next, "utf8");
    if (bytes + size > limit) break;
    out += next;
    bytes += size;
  }
  return out.trim();
};

type TParsedAnswer =
  | { ok: true; decision: typeof HOOK_ALLOW | typeof HOOK_DENY; message: string; reason: string }
  | { ok: false; cause: string; error: string };

/**
 * Anything but a well-formed allow or deny fails, so a hook can only let a request through by saying so. A
 * decision key in another case makes the answer ambiguous (Go reads {"decision":"allow","DECISION":"deny"} as
 * deny, JSON.parse as allow), so it fails too.
 */
export const parseMcpHookAnswer = (raw: Buffer): TParsedAnswer => {
  const notAnObject = {
    ok: false as const,
    cause: HookCause.InvalidJson,
    error: "its answer isn't a JSON object with string fields"
  };
  const badDecision = {
    ok: false as const,
    cause: HookCause.BadDecision,
    error: 'its answer has no decision of "allow" or "deny"'
  };
  let answer: unknown;
  try {
    answer = JSON.parse(raw.toString("utf8"));
  } catch {
    return notAnObject;
  }
  if (answer === null) return badDecision;
  if (typeof answer !== "object" || Array.isArray(answer)) return notAnObject;

  let decision: unknown;
  let ambiguous = false;
  let message = "";
  let reason = "";
  for (const [key, value] of Object.entries(answer as Record<string, unknown>)) {
    const field = foldCase(key);
    if (field !== "decision" && field !== "message" && field !== "reason") continue;
    if (value !== null && typeof value !== "string") return notAnObject;
    if (field === "decision") {
      if (key === "decision") decision = value;
      else ambiguous = true;
    } else if (typeof value === "string") {
      if (field === "message") message = value;
      else reason = value;
    }
  }
  if (ambiguous) {
    return { ok: false, cause: HookCause.BadDecision, error: "its answer names its decision in more than one way" };
  }
  if (decision !== HOOK_ALLOW && decision !== HOOK_DENY) return badDecision;
  return { ok: true, decision, message, reason };
};

class HookCallError extends Error {
  constructor(
    readonly hookCause: string,
    message: string
  ) {
    super(message);
    this.name = "HookCallError";
  }
}

// Ranges that can't route past the operator's own network. "reserved" is left out on purpose: it holds NAT64 and 6to4,
// which carry a public IPv4 address, so a hook there would be sent in plaintext across the internet.
const LOCAL_NETWORK_IP_RANGES = new Set(["private", "loopback", "uniqueLocal", "linkLocal", "carrierGradeNat"]);

const $isLocalNetworkAddress = (address: string) => {
  try {
    return LOCAL_NETWORK_IP_RANGES.has(getIpRange(address));
  } catch {
    return false;
  }
};

const stripBrackets = (host: string) => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);

// An http:// hook is allowed only to an address that never leaves the operator's network, and only when the
// instance allows private addresses at all. The addresses checked here are the ones the request is pinned to.
const $pinPlainHttpHook = async (target: URL, resolve: TAskMcpHookInput["resolve"]) => {
  if (!getConfig().ALLOW_INTERNAL_IP_CONNECTIONS) return null;
  const host = stripBrackets(target.hostname).replace(/\.$/, "");
  const family = isIP(host);
  const entries: LookupAddress[] = family
    ? [{ address: host, family }]
    : await (resolve ? resolve(host) : dns.lookup(host, { all: true }));
  if (entries.length === 0 || !entries.every((entry) => $isLocalNetworkAddress(entry.address))) return null;
  return entries;
};

const $abortable = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolvePromise, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });

const $readCapped = async (res: http.IncomingMessage) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MCP_HOOK_MAX_ANSWER) {
      res.destroy();
      throw new HookCallError(HookCause.TooLarge, `its answer is larger than ${MCP_HOOK_MAX_ANSWER / 1024} KB`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
};

// Only an error's code or a message written for users is kept: an http error can name the hook's URL.
const describeTransportError = (error: unknown) => {
  if (error instanceof BadRequestError) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? `the connection failed (${code})` : "the connection failed";
};

const $send = async ({
  url,
  body,
  headers,
  signal,
  resolve
}: {
  url: URL;
  body: Buffer;
  headers: Record<string, string>;
  signal: AbortSignal;
  resolve: TAskMcpHookInput["resolve"];
}) => {
  let pinned: LookupAddress[] | null = null;
  if (url.protocol === "http:") {
    pinned = await $pinPlainHttpHook(url, resolve);
    if (!pinned) {
      throw new HookCallError(
        HookCause.Unreachable,
        "its URL is http://, which is allowed only for a private address on an instance that allows them"
      );
    }
  }
  const res = await openSafeHttpsStream({
    url: url.toString(),
    method: "POST",
    headers,
    body,
    signal,
    connectTimeoutMs: MCP_HOOK_TIMEOUT_MS,
    resolve: pinned ? async () => pinned! : resolve,
    reservedIpsMaxAgeMs: MCP_LIMITS.reservedIpsMaxAgeMs,
    allowHttp: Boolean(pinned),
    maxSockets: HOOK_CALLS_PER_POD
  });
  const status = res.statusCode ?? 0;
  // The Location header is never read: it is the hook server's URL, path and all.
  if (status >= 300 && status < 400) {
    res.destroy();
    throw new HookCallError(
      HookCause.Redirect,
      `it answered with a redirect (${status}), which the gateway doesn't follow`
    );
  }
  if (status < 200 || status >= 300) {
    res.destroy();
    throw new HookCallError(`status_${status}`, `it answered with status ${status}`);
  }
  return $readCapped(res);
};

const $ask = async (
  hook: TResolvedServiceHook,
  payload: Record<string, unknown>,
  deliveryId: string,
  callerSignal: AbortSignal,
  resolve: TAskMcpHookInput["resolve"]
): Promise<TAskResult> => {
  let url: URL | null = null;
  try {
    url = new URL(hook.url);
  } catch {
    url = null;
  }
  // The pattern refuses https:///host, which the WHATWG parser reads as https://host/ and the CLI as no host.
  if (!url || !/^https?:\/\/[^/\\]/i.test(hook.url) || !url.hostname || !hook.secret) {
    return {
      decision: HOOK_FAILED,
      cause: HookCause.BrokenConfig,
      error: "the hook URL or signing secret can't be used"
    };
  }
  // Only the scheme and host are ever logged: a hook's path can carry a token.
  const origin = `${url.protocol}//${url.host}`;
  const fail = (cause: string, error: string): TAskResult => ({ decision: HOOK_FAILED, cause, error, origin });

  const body = encodeMcpHookPayload({ ...payload, deliveryId });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "infisical-agent-vault-managed-mcp-gateway",
    "Accept-Encoding": "identity",
    "webhook-id": deliveryId,
    "webhook-timestamp": timestamp,
    "webhook-signature": signMcpHook(hook.secret, deliveryId, timestamp, body),
    "Idempotency-Key": deliveryId
  };

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), MCP_HOOK_TIMEOUT_MS);
  const signal = AbortSignal.any([callerSignal, deadline.signal]);
  try {
    const raw = await $abortable($send({ url, body, headers, signal, resolve }), signal);
    const answer = parseMcpHookAnswer(raw);
    if (!answer.ok) return fail(answer.cause, answer.error);
    return {
      decision: answer.decision,
      message: cleanHookText(answer.message, MAX_HOOK_MESSAGE),
      reason: cleanHookText(answer.reason, MAX_HOOK_REASON),
      origin
    };
  } catch (error) {
    if (error instanceof HookCallError) return fail(error.hookCause, error.message);
    if (deadline.signal.aborted || error instanceof SafeStreamConnectTimeoutError) {
      return fail(HookCause.Timeout, "it didn't answer in time");
    }
    if (callerSignal.aborted) return fail(HookCause.Unreachable, "the request ended before the hook answered");
    return fail(HookCause.Unreachable, describeTransportError(error));
  } finally {
    clearTimeout(timer);
  }
};

const toLogFields = (out: TOutcome): Record<string, unknown> => ({
  hook: out.decision,
  hookMs: out.durationMs,
  deliveryId: out.deliveryId,
  ...(out.origin ? { hookUrl: out.origin } : {}),
  ...(out.cause ? { hookCause: out.cause } : {}),
  ...(out.reason ? { hookReason: out.reason } : {}),
  ...(out.error ? { hookError: out.error } : {})
});

const toSessionLogHook = (out: TOutcome): TMcpHookSessionLogEntry => ({
  decision: out.decision as TMcpHookSessionLogEntry["decision"],
  ...(out.reason ? { reason: out.reason } : {}),
  ...(out.cause ? { cause: out.cause } : {}),
  durationMs: out.durationMs,
  ...(out.deliveryId ? { deliveryId: out.deliveryId } : {})
});

/**
 * Asks the service's hook about one request to its MCP server, the way the CLI does, and never throws. A request
 * the hook's narrowing doesn't pick is allowed without asking; anything but a well-formed allow refuses it.
 */
export const askMcpHook = async ({
  hook,
  payload: request,
  signal,
  orgId,
  resolve
}: TAskMcpHookInput): Promise<TMcpHookDecision> => {
  const start = Date.now();
  const deliveryId = uuidv7();
  let result: TAskResult;
  try {
    const payload =
      "connection" in request ? buildConnectionHookPayload(hook, request) : buildMcpHookPayload(hook, request)?.payload;
    if (!payload) return { allowed: true };

    const admission = await hookCallLimiter.tryRun(orgId, () => $ask(hook, payload, deliveryId, signal, resolve));
    result = admission.admitted
      ? admission.value
      : { decision: HOOK_FAILED, cause: HookCause.Busy, error: "too many hook calls are in flight" };
  } catch (error) {
    logger.error(
      `askMcpHook: unexpected failure asking a hook [hookId=${hook.id}] [orgId=${orgId}] [error=${(error as Error)?.name ?? "unknown"}]`
    );
    result = { decision: HOOK_FAILED, cause: HookCause.Unreachable, error: "the hook call failed" };
  }
  const out: TOutcome = {
    reason: "",
    message: "",
    cause: "",
    error: "",
    origin: "",
    ...result,
    deliveryId,
    durationMs: Date.now() - start
  };

  const logFields = toLogFields(out);
  if (out.decision === HOOK_ALLOW) return { allowed: true, logFields };
  const isConnection = "connection" in request;
  const deniedMessage = isConnection
    ? cleanHookText(out.message, MAX_HOOK_CONNECTION_MESSAGE) || MCP_HOOK_DENIED_CONNECTION_MESSAGE
    : out.message || MCP_HOOK_DENIED_MESSAGE;
  const refusal: TMcpHookRefusal =
    out.decision === HOOK_DENY
      ? { code: "hook-denied", message: deniedMessage, decision: "blocked" }
      : {
          code: "hook-failed",
          message: isConnection ? MCP_HOOK_FAILED_CONNECTION_MESSAGE : MCP_HOOK_FAILED_MESSAGE,
          decision: "error"
        };
  return { allowed: false, refusal, logFields, sessionLogHook: toSessionLogHook(out) };
};

/**
 * The CLI's answer to one refused message: a tool call gets a tool result with isError set, which clients hand to
 * the model, and anything else a JSON-RPC error with the same text.
 */
export const mcpHookRefusalReply = (refusal: TMcpHookRefusal, message: { id: unknown; method: string }) =>
  message.method === "tools/call"
    ? {
        jsonrpc: "2.0",
        id: message.id ?? null,
        result: { isError: true, content: [{ type: "text", text: refusal.message }] }
      }
    : { jsonrpc: "2.0", id: message.id ?? null, error: { code: JSONRPC_HOOK_REFUSED, message: refusal.message } };
