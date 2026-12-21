import { scanJsonElements } from "./masking/mcp-json-scan";
import { MCP_LIMITS } from "./protection/limits";
import { MCP_TEXT } from "./texts";

export const MCP_ERA_MODERN = "modern";
export const MCP_ERA_LEGACY = "legacy";
export type TMcpEra = typeof MCP_ERA_MODERN | typeof MCP_ERA_LEGACY;

export const MCP_MODERN_VERSION = "2026-07-28";
// What a legacy client that sends no MCP-Protocol-Version header speaks, per the 2025-06-18 transport.
export const MCP_DEFAULT_LEGACY_VERSION = "2025-03-26";
export const MCP_LATEST_LEGACY_VERSION = "2025-11-25";
// Newest first, so a legacy initialize asking for a version this gateway doesn't know is answered with the first.
export const MCP_LEGACY_VERSIONS = [MCP_LATEST_LEGACY_VERSION, "2025-06-18", MCP_DEFAULT_LEGACY_VERSION];
export const mcpSupportedVersions = () => [MCP_MODERN_VERSION, ...MCP_LEGACY_VERSIONS];
export const isLegacyMcpVersion = (version: string) => MCP_LEGACY_VERSIONS.includes(version);

export const MCP_META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const MCP_META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const MCP_META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const MCP_META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export const MCP_METHOD_TOOLS_CALL = "tools/call";
export const MCP_CLIENT_NAME = "infisical-agent-vault";
// Where the CLI sends its own version; the managed MCP gateway has none.
export const MCP_MANAGED_VERSION = "managed";

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
// The MCP gateway's own refusals, such as the free limit, outside the ranges JSON-RPC and MCP reserve.
export const JSONRPC_PROXY_REFUSED = -31000;
export const MCP_HEADER_MISMATCH = -32020;
export const MCP_UNSUPPORTED_VERSION = -32022;

const MCP_HEADER_SENTINEL_PREFIX = "=?base64?";
const MCP_HEADER_SENTINEL_SUFFIX = "?=";

// Far more than any JSON-RPC message, its params or _meta hold.
const STRICT_OBJECT_MAX_MEMBERS = 1024;

// An answer given before, or instead of, any JSON-RPC handling: an HTTP status with a JSON-RPC error.
export class McpHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: number,
    message: string,
    public readonly data?: unknown
  ) {
    super(message);
    this.name = "McpHttpError";
  }
}

const badRequest = (code: number, message: string, data?: unknown) => new McpHttpError(400, code, message, data);

const isSpace = (code: number) => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

export const rawSpaceEnd = (raw: string, start: number) => {
  let i = start;
  while (i < raw.length && isSpace(raw.charCodeAt(i))) i += 1;
  return i;
};

// The end of the string that opens at raw[start]: a quote ends it unless an odd run of backslashes comes before it.
export const rawStringEnd = (raw: string, start: number) => {
  let i = start + 1;
  for (;;) {
    const quote = raw.indexOf('"', i);
    if (quote < 0) return raw.length;
    let slashes = 0;
    for (let j = quote - 1; j > start && raw.charCodeAt(j) === 0x5c; j -= 1) slashes += 1;
    i = quote + 1;
    if (slashes % 2 === 0) return i;
  }
};

// The end of the valid JSON value that starts at raw[start].
export const rawValueEnd = (raw: string, start: number) => {
  let depth = 0;
  let i = start;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '"') {
      i = rawStringEnd(raw, i);
      if (depth === 0) return i;
    } else if (c === "{" || c === "[") {
      depth += 1;
      i += 1;
    } else if (c === "}" || c === "]") {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
    } else if (depth === 0) {
      while (i < raw.length && raw[i] !== "," && raw[i] !== "}" && raw[i] !== "]" && !isSpace(raw.charCodeAt(i))) {
        i += 1;
      }
      return i;
    } else {
      i += 1;
    }
  }
  return i;
};

// Calls `each` with every member of a valid JSON object, its decoded key and its raw value, until it returns false.
// Returns false when raw isn't an object.
export type TRawObject = Map<string, string>;

export const eachObjectMember = (raw: string, each: (key: string, value: string) => boolean) => {
  let i = rawSpaceEnd(raw, 0);
  if (raw[i] !== "{") return false;
  i = rawSpaceEnd(raw, i + 1);
  while (i < raw.length && raw[i] === '"') {
    const keyEnd = rawStringEnd(raw, i);
    const key = JSON.parse(raw.slice(i, keyEnd)) as string;
    const start = rawSpaceEnd(raw, rawSpaceEnd(raw, keyEnd) + 1);
    const end = rawValueEnd(raw, start);
    if (!each(key, raw.slice(start, end))) return true;
    i = rawSpaceEnd(raw, end);
    if (raw[i] === ",") i = rawSpaceEnd(raw, i + 1);
  }
  return true;
};

// The members of a valid JSON object, raw, the last of a repeated key winning as in the JSON a server decodes. Null when
// raw isn't an object.
export const rawObjectMembers = (raw: string): TRawObject | null => {
  const members: TRawObject = new Map();
  const isObject = eachObjectMember(raw, (key, value) => {
    members.set(key, value);
    return true;
  });
  return isObject ? members : null;
};

// Calls `each` with every element of a valid JSON array, raw, until it returns false. Returns false for a non-array.
export const eachArrayElement = (raw: string, each: (value: string) => boolean) => {
  let i = rawSpaceEnd(raw, 0);
  if (raw[i] !== "[") return false;
  i = rawSpaceEnd(raw, i + 1);
  while (i < raw.length && raw[i] !== "]") {
    const end = rawValueEnd(raw, i);
    if (!each(raw.slice(i, end))) return true;
    i = rawSpaceEnd(raw, end);
    if (raw[i] === ",") i = rawSpaceEnd(raw, i + 1);
  }
  return true;
};

const isValidJson = (raw: string) => {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
};

// One JSON object's members as raw JSON. A key repeated, or spelled twice in different cases, is refused: parsers
// disagree on which copy wins. Values stay raw, so what is passed on keeps the bytes it came with.
export const strictObject = (raw: string, { validated = false } = {}): TRawObject | null => {
  if (!validated && !isValidJson(raw)) return null;
  const out: TRawObject = new Map();
  const folded = new Set<string>();
  let refused = false;
  const isObject = eachObjectMember(raw, (key, value) => {
    const lower = key.toLowerCase();
    if (out.size >= STRICT_OBJECT_MAX_MEMBERS || folded.has(lower)) {
      refused = true;
      return false;
    }
    folded.add(lower);
    out.set(key, value);
    return true;
  });
  return isObject && !refused ? out : null;
};

export const isJsonObject = (raw: string | undefined) => raw !== undefined && raw.trimStart().startsWith("{");

export const jsonString = (raw: string | undefined): string | null => {
  if (raw === undefined || !raw.trimStart().startsWith('"')) return null;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return null;
  }
};

const INTEGER_PATTERN = /^-?(0|[1-9][0-9]*)$/;
const INT64_MAX = BigInt("9223372036854775807");
const INT64_MIN = BigInt("-9223372036854775808");

// A string, or an integer within int64, in a canonical spelling, as the CLI hands an id back.
export const validJsonRpcId = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    const value = jsonString(trimmed);
    if (value === null || Buffer.byteLength(value) > 256) return null;
    return JSON.stringify(value);
  }
  if (!INTEGER_PATTERN.test(trimmed)) return null;
  const n = BigInt(trimmed);
  return n > INT64_MAX || n < INT64_MIN ? null : trimmed;
};

export type TInboundMcp = {
  // Raw JSON, null for a notification.
  id: string | null;
  method: string;
  params: TRawObject | null;
  meta: TRawObject | null;
};

// Exactly one JSON-RPC 2.0 request or notification: no batch, no response, no member outside the four the protocol
// defines.
export const parseInboundMcp = (body: Buffer): TInboundMcp => {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw badRequest(JSONRPC_PARSE_ERROR, MCP_TEXT.notUtf8);
  }
  if (text.replace(/^[ \t\r\n]+/, "").startsWith("[")) throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.noBatches);
  // The same caps as a server's reply, for the same reason: parsing holds many times the body's size.
  if (!scanJsonElements(text, { maxElements: MCP_LIMITS.maxJsonElements, maxDepth: MCP_LIMITS.maxJsonDepth }).ok) {
    throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.tooComplex);
  }
  const members = strictObject(text);
  if (!members) throw badRequest(JSONRPC_PARSE_ERROR, MCP_TEXT.notSingleMessage);
  for (const key of members.keys()) {
    if (key === "result" || key === "error") throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.noResponses);
    if (!["jsonrpc", "id", "method", "params"].includes(key)) {
      throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.unknownMember);
    }
  }
  if (jsonString(members.get("jsonrpc")) !== "2.0") throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.needsJsonrpc);
  const method = jsonString(members.get("method"));
  if (!method) throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.noMethod);

  const msg: TInboundMcp = { id: null, method, params: null, meta: null };
  const rawId = members.get("id");
  if (rawId !== undefined) {
    msg.id = validJsonRpcId(rawId);
    if (msg.id === null) throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.badId);
  }
  const rawParams = members.get("params");
  if (rawParams !== undefined) {
    if (!isJsonObject(rawParams)) throw badRequest(JSONRPC_INVALID_PARAMS, MCP_TEXT.paramsObject);
    msg.params = strictObject(rawParams, { validated: true });
    if (!msg.params) throw badRequest(JSONRPC_INVALID_PARAMS, MCP_TEXT.paramsUnreadable);
    const rawMeta = msg.params.get("_meta");
    if (rawMeta !== undefined) {
      if (!isJsonObject(rawMeta)) throw badRequest(JSONRPC_INVALID_PARAMS, MCP_TEXT.metaObject);
      msg.meta = strictObject(rawMeta, { validated: true });
      if (!msg.meta) throw badRequest(JSONRPC_INVALID_PARAMS, MCP_TEXT.metaUnreadable);
    }
  }
  return msg;
};

type THeaders = Record<string, string | string[] | undefined>;

export const headerValues = (headers: THeaders, name: string): string[] => {
  const value = headers[name.toLowerCase()];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
};

// Which protocol revision a message speaks. A legacy initialize, or a request with no version in its _meta, is legacy;
// one with a version there is modern and its header has to agree.
export const detectEra = (msg: TInboundMcp, headers: THeaders): { era: TMcpEra; version: string } => {
  const headerValuesSent = headerValues(headers, "mcp-protocol-version");
  if (headerValuesSent.length > 1) throw badRequest(MCP_HEADER_MISMATCH, MCP_TEXT.oneVersionHeader);
  const headerVersion = headerValuesSent.length === 1 ? headerValuesSent[0].trim() : "";

  if (msg.method === "initialize") {
    const requested = jsonString(msg.params?.get("protocolVersion"));
    return {
      era: MCP_ERA_LEGACY,
      version: requested && isLegacyMcpVersion(requested) ? requested : MCP_LATEST_LEGACY_VERSION
    };
  }

  const rawMetaVersion = msg.meta?.get(MCP_META_PROTOCOL_VERSION);
  if (rawMetaVersion !== undefined) {
    const metaVersion = jsonString(rawMetaVersion);
    if (metaVersion === null) throw badRequest(JSONRPC_INVALID_PARAMS, MCP_TEXT.metaVersionString);
    if (headerVersion !== metaVersion) throw badRequest(MCP_HEADER_MISMATCH, MCP_TEXT.versionMismatch);
    if (metaVersion !== MCP_MODERN_VERSION) {
      throw badRequest(MCP_UNSUPPORTED_VERSION, MCP_TEXT.unsupportedVersion, {
        supported: mcpSupportedVersions(),
        requested: metaVersion
      });
    }
    return { era: MCP_ERA_MODERN, version: metaVersion };
  }

  if (headerVersion === "") return { era: MCP_ERA_LEGACY, version: MCP_DEFAULT_LEGACY_VERSION };
  if (isLegacyMcpVersion(headerVersion)) return { era: MCP_ERA_LEGACY, version: headerVersion };
  if (headerVersion === MCP_MODERN_VERSION) {
    throw badRequest(MCP_HEADER_MISMATCH, MCP_TEXT.modernNeedsMeta(MCP_MODERN_VERSION));
  }
  throw badRequest(JSONRPC_INVALID_REQUEST, MCP_TEXT.unsupportedVersionList(mcpSupportedVersions()));
};

// Undoes the base64 sentinel encoding the 2026-07-28 transport defines for header values that aren't plain ASCII. A
// value that isn't encoded must be plain visible ASCII.
export const decodeMcpHeaderValue = (value: string): string | null => {
  if (
    value.startsWith(MCP_HEADER_SENTINEL_PREFIX) &&
    value.endsWith(MCP_HEADER_SENTINEL_SUFFIX) &&
    value.length >= MCP_HEADER_SENTINEL_PREFIX.length + MCP_HEADER_SENTINEL_SUFFIX.length
  ) {
    const inner = value.slice(MCP_HEADER_SENTINEL_PREFIX.length, value.length - MCP_HEADER_SENTINEL_SUFFIX.length);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(inner) || inner.length % 4 !== 0) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(inner, "base64"));
    } catch {
      return null;
    }
  }
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 || c > 0x7e) && c !== 0x09) return null;
  }
  return value;
};

export const encodeMcpHeaderValue = (value: string) => {
  const plain =
    value !== "" &&
    value === value.trim() &&
    !(value.startsWith(MCP_HEADER_SENTINEL_PREFIX) && value.endsWith(MCP_HEADER_SENTINEL_SUFFIX)) &&
    /^[\x20-\x7e]*$/.test(value);
  if (plain) return value;
  return `${MCP_HEADER_SENTINEL_PREFIX}${Buffer.from(value, "utf8").toString("base64")}${MCP_HEADER_SENTINEL_SUFFIX}`;
};

// Modern requests mirror their method, and a tool call its tool's name, into headers an intermediary may route on, so
// both have to agree with the body.
export const validateMcpRoutingHeaders = (msg: TInboundMcp, headers: THeaders) => {
  const methods = headerValues(headers, "mcp-method");
  if (methods.length !== 1 || methods[0] !== msg.method) throw badRequest(MCP_HEADER_MISMATCH, MCP_TEXT.methodHeader);
  const names = headerValues(headers, "mcp-name");
  if (msg.method !== MCP_METHOD_TOOLS_CALL) {
    if (names.length > 1) throw badRequest(MCP_HEADER_MISMATCH, MCP_TEXT.oneNameHeader);
    return;
  }
  if (names.length !== 1) throw badRequest(MCP_HEADER_MISMATCH, MCP_TEXT.callNeedsNameHeader);
  const tool = jsonString(msg.params?.get("name")) ?? "";
  if (decodeMcpHeaderValue(names[0]) !== tool) throw badRequest(MCP_HEADER_MISMATCH, MCP_TEXT.nameHeaderMismatch);
};

export const acceptsEventStream = (headers: THeaders) =>
  headerValues(headers, "accept").some((value) =>
    value.split(",").some((part) => part.split(";")[0].trim().toLowerCase() === "text/event-stream")
  );

// Raw JSON in, raw JSON out, so ids and results keep the bytes they came with.
export const jsonRpcErrorBody = (id: string | null, code: number, message: string, data?: unknown) =>
  `{"jsonrpc":"2.0","id":${id ?? "null"},"error":${JSON.stringify(data === undefined ? { code, message } : { code, message, data })}}`;

export const jsonRpcResultBody = (id: string | null, rawResult: string) =>
  `{"jsonrpc":"2.0","id":${id ?? "null"},"result":${rawResult}}`;

export const toolErrorResult = (text: string) => JSON.stringify({ isError: true, content: [{ type: "text", text }] });

// One data line per line of the payload: an upstream's result is passed on with the bytes it came with, and a line
// break inside one data line would end the field, or the event, early.
export const sseMessageEvent = (data: string) =>
  `event: message\n${data
    .split(/\r\n|\r|\n/)
    .map((line) => `data: ${line}\n`)
    .join("")}\n`;

// Whether a JSON-RPC error is one only a 2026-07-28 server sends.
export const isModernJsonRpcError = (status: number, code: number) => {
  if (code === MCP_HEADER_MISMATCH || code === -32021 || code === MCP_UNSUPPORTED_VERSION) {
    return status >= 400 && status < 500;
  }
  return code === JSONRPC_METHOD_NOT_FOUND && status === 404;
};
