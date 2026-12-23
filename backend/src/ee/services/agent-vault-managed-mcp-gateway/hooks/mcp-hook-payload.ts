import { isUtf8 } from "node:buffer";
import { createHmac } from "node:crypto";

import { TResolvedServiceHook } from "../../agent-vault-proxy/agent-vault-proxy-types";

export const MCP_HOOK_PAYLOAD_VERSION = "1";
// What the payload's proxy.version says for the managed gateway, where the CLI sends its own version.
export const MANAGED_MCP_HOOK_PROXY_VERSION = "managed";
export const MCP_HOOK_MAX_BODY_PREFIX = 1024 * 1024;

const MCP_SESSION_ID_HEADER = "mcp-session-id";
const MCP_PARAM_HEADER_PREFIX = "mcp-param-";
const MCP_NAME_HEADER = "mcp-name";
const MCP_METHOD_TOOLS_CALL = "tools/call";

type THeaderValue = string | string[] | number | undefined;

export type TMcpHookSession = {
  id: string;
  label: string | null;
  actor: { type: string; id: string; name: string; email: string | null };
  onBehalfOf: { id: string; name: string; email: string | null } | null;
  metadata: Record<string, string>;
  source: string;
  client: { id: string; name: string; host: string | null; key: string | null } | null;
};

/**
 * What the managed gateway is about to send to an MCP server, before substitutions, custom headers and the
 * credential, so the hook judges what the app asked for and never sees a value Infisical holds.
 */
export type TMcpHookRequest = {
  // The managed gateway's id, sent as proxy.id.
  proxyId: string;
  // resolve's session view with the session's id.
  session: TMcpHookSession;
  service: { id: string; name: string; accessBundleId: string | null; accessBundleName: string | null };
  upstream: {
    method: string;
    // The service's MCP server URL. Its query is never sent: it comes from the admin and may hold a key.
    url: string;
    headers: Record<string, THeaderValue>;
    body: Buffer | null;
  };
};

/**
 * A database connection the managed gateway is about to open for one query, asked about before it connects. The CLI
 * asks once per connection with the same `connection` object (hook.go `hookPayloadConnection`).
 */
export type TMcpHookConnectionRequest = Omit<TMcpHookRequest, "upstream"> & {
  service: TMcpHookRequest["service"] & { type: string };
  connection: { host: string; port: number; database: string | null };
};

export type TMcpHookCall = { id?: string | number | null; method: string; tool?: string };

export type TMcpHookPayloadMcp = { calls: TMcpHookCall[]; parsed: boolean };

const headerValues = (headers: Record<string, THeaderValue>, name: string): string[] => {
  const out: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name || value === undefined) continue;
    if (Array.isArray(value)) out.push(...value);
    else out.push(String(value));
  }
  return out;
};

const hasExtendedParameter = (value: string) => {
  let inName = false;
  let inQuote = false;
  let escaped = false;
  for (const c of value) {
    if (escaped) escaped = false;
    else if (inQuote) {
      escaped = c === "\\";
      inQuote = c !== '"';
    } else if (c === '"') inQuote = true;
    else if (c === ";") inName = true;
    else if (c === "=") inName = false;
    else if (c === "*" && inName) return true;
  }
  return false;
};

const MEDIA_TYPE_PATTERN = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const PARAM_PATTERN = /^\s*([!#$%&'*+.^_`|~0-9a-z-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[!#$%&'*+.^_`|~0-9a-z-]+)\s*$/i;

// Whether a server would decode the body as UTF-8, the only encoding read here. A charset other than UTF-8, two
// Content-Type headers, a value that doesn't parse or an RFC 2231 parameter leave the body unparsed, as in the CLI.
const isUtf8Request = (headers: Record<string, THeaderValue>) => {
  const values = headerValues(headers, "content-type");
  if (values.length === 0) return true;
  if (values.length > 1 || hasExtendedParameter(values[0])) return false;
  const [mediaType, ...rawParams] = values[0].split(";");
  if (!MEDIA_TYPE_PATTERN.test(mediaType.trim())) return false;
  const params = new Map<string, string>();
  for (const raw of rawParams) {
    if (raw.trim() === "") continue;
    const match = PARAM_PATTERN.exec(raw);
    if (!match) return false;
    const name = match[1].toLowerCase();
    if (params.has(name)) return false;
    params.set(name, match[2].startsWith('"') ? match[2].slice(1, -1).replace(/\\(.)/g, "$1") : match[2]);
  }
  const charset = params.get("charset");
  return charset === undefined || ["utf-8", "utf8"].includes(charset.toLowerCase());
};

// Stricter than Go's EqualFold (a dotless i also folds to i), which only ever refuses more.
export const foldCase = (value: string) => value.toLowerCase().toUpperCase().toLowerCase();

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A key in another case makes a message unreadable: servers disagree on which copy wins, so the name checked could
// otherwise differ from the one the server runs.
const hasCaseVariant = (object: Record<string, unknown>, name: string) =>
  Object.keys(object).some((key) => key !== name && foldCase(key) === name);

const UNREADABLE = Symbol("unreadable");

const readMessage = (message: Record<string, unknown>): TMcpHookCall | null | typeof UNREADABLE => {
  if (["method", "params", "id"].some((name) => hasCaseVariant(message, name))) return UNREADABLE;
  if (!("method" in message)) return null;
  if (typeof message.method !== "string") return UNREADABLE;
  const call: TMcpHookCall = { method: message.method };
  if ("id" in message) {
    const { id } = message;
    call.id = typeof id === "string" || typeof id === "number" ? id : null;
  }
  const { params } = message;
  if (!isPlainObject(params)) return call;
  if (hasCaseVariant(params, "name")) return UNREADABLE;
  if (message.method === MCP_METHOD_TOOLS_CALL && "name" in params) {
    if (typeof params.name !== "string" || params.name === "") return UNREADABLE;
    call.tool = params.name;
  }
  return call;
};

/** The messages in a body read whole. Anything odd leaves it unparsed, which makes a tool-narrowed hook ask. */
export const parseMcpHookCalls = (
  body: Buffer,
  truncated: boolean,
  headers: Record<string, THeaderValue>
): TMcpHookPayloadMcp => {
  const unparsed: TMcpHookPayloadMcp = { calls: [], parsed: false };
  if (truncated || !isUtf8Request(headers)) return unparsed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return unparsed;
  }
  let messages: unknown[];
  if (Array.isArray(parsed)) messages = parsed;
  else if (isPlainObject(parsed)) messages = [parsed];
  else return unparsed;

  const calls: TMcpHookCall[] = [];
  for (const message of messages) {
    if (!isPlainObject(message)) return unparsed;
    const call = readMessage(message);
    if (call === UNREADABLE) return unparsed;
    if (call) calls.push(call);
  }
  return { calls, parsed: true };
};

/**
 * Whether the hook's narrowing picks this request. Only tools narrow an MCP service: methods and paths are ignored,
 * so a hook with neither is asked about every request. A body that can't be parsed, and a tools/call naming no
 * tool, are asked about, so a call can't get past the hook by being unreadable.
 */
export const mcpHookPicks = (
  hook: Pick<TResolvedServiceHook, "tools">,
  headers: Record<string, THeaderValue>,
  mcp: TMcpHookPayloadMcp | null
) => {
  if (!hook.tools || hook.tools.length === 0) return true;
  const tools = new Set(hook.tools);
  if (headerValues(headers, MCP_NAME_HEADER).some((name) => tools.has(name))) return true;
  if (!mcp) return false;
  if (!mcp.parsed) return true;
  return mcp.calls.some((call) => call.method === MCP_METHOD_TOOLS_CALL && (!call.tool || tools.has(call.tool)));
};

const isRuneStart = (byte: number) => byte < 0x80 || byte >= 0xc0;

const runeLength = (lead: number) => {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 1;
};

// A prefix cut part way through a character would otherwise fail the UTF-8 check and go out as base64.
const trimPartialRune = (bytes: Buffer) => {
  for (let i = 1; i <= 4 && i <= bytes.length; i += 1) {
    if (isRuneStart(bytes[bytes.length - i])) {
      return runeLength(bytes[bytes.length - i]) > i ? bytes.subarray(0, bytes.length - i) : bytes;
    }
  }
  return bytes;
};

// UTF-8 text when the prefix is, else base64. A compressed body is always base64: its bytes are not the text.
export const mcpHookBodyText = (prefix: Buffer, truncated: boolean, headers: Record<string, THeaderValue>) => {
  const [encoding] = headerValues(headers, "content-encoding");
  if (!encoding || encoding.toLowerCase() === "identity") {
    const text = truncated ? trimPartialRune(prefix) : prefix;
    if (isUtf8(text)) return { body: text.toString("utf8"), bodyEncoding: "utf8" };
  }
  return { body: prefix.toString("base64"), bodyEncoding: "base64" };
};

// The upstream session id is left out, since a server that takes no credential would accept it alone, and so are
// the Mcp-Param headers, which carry body values after substitution.
export const mcpHookHeaders = (headers: Record<string, THeaderValue>) => {
  const out: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (value === undefined || key === MCP_SESSION_ID_HEADER || key.startsWith(MCP_PARAM_HEADER_PREFIX)) continue;
    (out[key] ??= []).push(...(Array.isArray(value) ? value : [String(value)]));
  }
  return Object.fromEntries(
    Object.keys(out)
      .sort()
      .map((key) => [key, out[key]])
  );
};

const sortedRecord = (record: Record<string, string>) =>
  Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]])
  );

// What every payload starts with, field for field and in the CLI's order: who is asking, about which service.
const payloadHead = (
  hook: Pick<TResolvedServiceHook, "id" | "name">,
  { proxyId, session, service }: Pick<TMcpHookRequest, "proxyId" | "session" | "service">,
  serviceType: string
) => ({
  version: MCP_HOOK_PAYLOAD_VERSION,
  deliveryId: "",
  proxy: { id: proxyId, version: MANAGED_MCP_HOOK_PROXY_VERSION },
  hook: { id: hook.id, name: hook.name },
  session: {
    id: session.id,
    label: session.label,
    actor: { type: session.actor.type, id: session.actor.id, name: session.actor.name, email: session.actor.email },
    onBehalfOf: session.onBehalfOf
      ? { id: session.onBehalfOf.id, name: session.onBehalfOf.name, email: session.onBehalfOf.email }
      : null,
    metadata: sortedRecord(session.metadata ?? {}),
    source: session.source,
    client: session.client
      ? { id: session.client.id, name: session.client.name, host: session.client.host, key: session.client.key }
      : null
  },
  service: {
    id: service.id,
    name: service.name,
    type: serviceType,
    accessBundle:
      service.accessBundleId || service.accessBundleName
        ? { id: service.accessBundleId ?? "", name: service.accessBundleName ?? "" }
        : null
  }
});

export type TMcpHookPayloadParts = {
  payload: Record<string, unknown>;
  mcp: TMcpHookPayloadMcp;
};

/**
 * The payload the CLI sends for an MCP request, field for field, without its deliveryId. Null when the hook's
 * narrowing doesn't pick the request, which then goes through without asking.
 */
export const buildMcpHookPayload = (
  hook: Pick<TResolvedServiceHook, "id" | "name" | "tools">,
  request: TMcpHookRequest
): TMcpHookPayloadParts | null => {
  const { upstream } = request;
  const whole = upstream.body ?? Buffer.alloc(0);
  const truncated = whole.length > MCP_HOOK_MAX_BODY_PREFIX;
  const prefix = truncated ? whole.subarray(0, MCP_HOOK_MAX_BODY_PREFIX) : whole;

  const mcp = parseMcpHookCalls(prefix, truncated, upstream.headers);
  if (!mcpHookPicks(hook, upstream.headers, prefix.length === 0 ? null : mcp)) return null;

  const target = new URL(upstream.url);
  let host = target.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const scheme = target.protocol.replace(/:$/, "");

  const payload = {
    ...payloadHead(hook, request, "mcp"),
    request: {
      method: upstream.method,
      scheme,
      host,
      port: target.port || (scheme === "http" ? "80" : "443"),
      path: target.pathname || "/",
      query: "",
      headers: mcpHookHeaders(upstream.headers),
      ...mcpHookBodyText(prefix, truncated, upstream.headers),
      bodyTruncated: truncated
    },
    mcp: {
      calls: mcp.calls.map((call) => ({
        ...("id" in call ? { id: call.id } : {}),
        method: call.method,
        ...(call.tool ? { tool: call.tool } : {})
      })),
      parsed: mcp.parsed
    },
    connection: null
  };
  return { payload, mcp };
};

/**
 * The payload the CLI sends before it opens a database connection (askNativeHook): no request and no MCP calls, only
 * where the connection goes. Every connection is asked about, whatever the hook's narrowing, as in the CLI.
 */
export const buildConnectionHookPayload = (
  hook: Pick<TResolvedServiceHook, "id" | "name">,
  request: TMcpHookConnectionRequest
): Record<string, unknown> => ({
  ...payloadHead(hook, request, request.service.type),
  request: null,
  mcp: null,
  connection: {
    host: request.connection.host,
    port: String(request.connection.port),
    database: request.connection.database ?? ""
  }
});

// Go's encoder, which the CLI signs with, writes U+2028 and U+2029 escaped; JSON.stringify doesn't.
export const encodeMcpHookPayload = (payload: Record<string, unknown>) =>
  Buffer.from(
    JSON.stringify(payload)
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029"),
    "utf8"
  );

/** Standard Webhooks: the id and timestamp are signed with the body, so neither can be replaced on a replay. */
export const signMcpHook = (secret: string | Buffer, id: string, timestamp: string, body: Buffer) =>
  `v1,${createHmac("sha256", secret).update(`${id}.${timestamp}.`).update(body).digest("base64")}`;
