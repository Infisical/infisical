import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import { replaceWithinLimit, SURFACE } from "./forward-fns";
import { eachObjectMember, encodeMcpHeaderValue, rawObjectMembers, rawStringEnd } from "./jsonrpc";
import { MCP_LIMITS } from "./protection";

// The CLI's handling of a listed tool (mcp_aggregator.go): which tools an app may be offered, and the arguments a
// 2026-07-28 server wants mirrored into Mcp-Param-* headers.

export const MCP_TOOL_SEPARATOR = "__";
export const MCP_PREFIXED_TOOL_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

const MAX_HEADER_PATH_DEPTH = 16;
const MAX_HEADER_PATH_NAME = 256;
const MAX_HEADERS_PER_TOOL = 64;
const MAX_SCHEMA_CONTAINERS = 10_000;
const MAX_PARAM_HEADER_BYTES = 8 * 1024;
const MAX_PARAM_HEADERS_BYTES = 32 * 1024;
const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

export type TMcpParamHeader = { name: string; path: string[] };

// One tool as its server listed it: its members as raw JSON, as the app will see them, and the arguments it mirrors.
export type TMcpTool = { name: string; members: Map<string, string>; headers: TMcpParamHeader[] };

// A service's name becomes the prefix of every tool name, split off at the first "__", so a name that holds one, or ends
// in "_", can't be told apart from its tools.
export const usableServiceName = (name: string) =>
  name !== "" && !name.includes(MCP_TOOL_SEPARATOR) && !name.endsWith("_") && MCP_PREFIXED_TOOL_PATTERN.test(name);

const rawJson = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON;
const isRawJson = (JSON as unknown as { isRawJSON?: (value: unknown) => boolean }).isRawJSON;

// Numbers keep the text they came with, so a schema rewritten here reaches the app with the same values.
const parsePreservingNumbers = (raw: string): unknown =>
  JSON.parse(raw, (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && rawJson && context?.source !== undefined ? rawJson(context.source) : value
  );

const jsonContainers = (raw: string) => {
  let n = 0;
  for (let i = 0; i < raw.length;) {
    const c = raw[i];
    if (c === '"') {
      i = rawStringEnd(raw, i);
    } else {
      if (c === "{" || c === "[") n += 1;
      i += 1;
    }
  }
  return n;
};

const isHeaderToken = (s: string) => /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(s);

type TSchemaNode = unknown;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Every x-mcp-header annotation, checked against the 2026-07-28 rules: reachable from the root through properties
// alone, on a string, integer or boolean, a header token, and unique ignoring case. Null refuses the tool.
const collectMcpHeaders = (
  node: TSchemaNode,
  path: string[],
  reachable: boolean,
  seen: Set<string>
): TMcpParamHeader[] | null => {
  if (Array.isArray(node)) {
    const out: TMcpParamHeader[] = [];
    for (const item of node) {
      const found = collectMcpHeaders(item, path, false, seen);
      if (!found) return null;
      out.push(...found);
    }
    return out;
  }
  if (!isPlainObject(node)) return [];
  const out: TMcpParamHeader[] = [];
  if ("x-mcp-header" in node) {
    const name = node["x-mcp-header"];
    const { type } = node;
    if (
      !reachable ||
      path.length === 0 ||
      typeof name !== "string" ||
      name === "" ||
      !isHeaderToken(name) ||
      seen.has(name.toLowerCase()) ||
      (type !== "string" && type !== "integer" && type !== "boolean") ||
      seen.size >= MAX_HEADERS_PER_TOOL
    ) {
      return null;
    }
    seen.add(name.toLowerCase());
    out.push({ name, path: [...path] });
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === "x-mcp-header") {
      continue;
    }
    if (key === "properties") {
      if (!isPlainObject(child)) {
        continue;
      }
      for (const [prop, schema] of Object.entries(child)) {
        // Past the depth cap, or under an overlong name, nothing below counts as reachable, so an annotation down
        // there refuses the tool.
        const within = path.length < MAX_HEADER_PATH_DEPTH && prop.length <= MAX_HEADER_PATH_NAME;
        const found = collectMcpHeaders(schema, within ? [...path, prop] : path, within && reachable, seen);
        if (!found) return null;
        out.push(...found);
      }
      continue;
    }
    const found = collectMcpHeaders(child, path, false, seen);
    if (!found) return null;
    out.push(...found);
  }
  return out;
};

const stripMcpHeaders = (node: TSchemaNode): TSchemaNode => {
  if (Array.isArray(node)) return node.map(stripMcpHeaders);
  // A number kept as its source text is an object too, and rebuilding it would send {"rawJSON":"1"} to the app.
  if (!isPlainObject(node) || isRawJson?.(node)) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== "x-mcp-header")
      .map(([key, child]) => [key, stripMcpHeaders(child)])
  );
};

// A tool the app can call by its prefixed name and whose x-mcp-header annotations are valid. The annotations are taken
// out of what the app sees: the gateway mirrors them itself on the way up. badName is set when the name left it out.
export const parseUpstreamTool = (svc: { name: string }, raw: string): { tool: TMcpTool | null; badName: boolean } => {
  const members = new Map<string, string>();
  let fields = 0;
  const isObject = eachObjectMember(raw, (key, value) => {
    fields += 1;
    if (fields > MCP_LIMITS.maxToolFields) return false;
    members.set(key, value);
    return true;
  });
  if (!isObject || fields > MCP_LIMITS.maxToolFields) return { tool: null, badName: false };

  let name: unknown;
  try {
    name = members.has("name") ? JSON.parse(members.get("name")!) : undefined;
  } catch {
    name = undefined;
  }
  if (typeof name !== "string" || !name || !MCP_PREFIXED_TOOL_PATTERN.test(`${svc.name}${MCP_TOOL_SEPARATOR}${name}`)) {
    return { tool: null, badName: true };
  }

  const tool: TMcpTool = { name, members, headers: [] };
  const schemaRaw = members.get("inputSchema");
  if (schemaRaw !== undefined && (schemaRaw.includes("x-mcp-header") || schemaRaw.includes("\\u"))) {
    if (jsonContainers(schemaRaw) > MAX_SCHEMA_CONTAINERS) return { tool: null, badName: false };
    let schema: unknown;
    try {
      schema = parsePreservingNumbers(schemaRaw);
    } catch {
      return { tool: null, badName: false };
    }
    const headers = collectMcpHeaders(schema, [], true, new Set());
    if (!headers) return { tool: null, badName: false };
    tool.headers = headers;
    if (headers.length) {
      const copied = new Map(members);
      copied.set("inputSchema", JSON.stringify(stripMcpHeaders(schema)));
      tool.members = copied;
    }
  }
  return { tool, badName: false };
};

// The tool as the app lists it: its prefixed name, and its own name as the title when it has none.
export const prefixedToolJson = (svcName: string, tool: TMcpTool) => {
  const members = new Map(tool.members);
  members.set("name", JSON.stringify(`${svcName}${MCP_TOOL_SEPARATOR}${tool.name}`));
  if (!members.has("title")) members.set("title", JSON.stringify(tool.name));
  return `{${[...members].map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(",")}}`;
};

// A slice of a string keeps the whole string it was cut from alive, so a string held past its page is copied out.
const detached = (value: string) => Buffer.from(value, "utf8").toString("utf8");

// The tool with every member copied out of the page it was read from.
export const detachedTool = (tool: TMcpTool): TMcpTool => ({
  ...tool,
  members: new Map([...tool.members].map(([key, value]) => [key, detached(value)]))
});

// A JSON number that is a whole number within the safe integer range, however it is spelled, so 1.0 and 1e2 count and
// 2.5 doesn't. Worked on the digits, since a float would round a fraction near the limit to a whole number.
export const safeJsonInteger = (numberText: string): bigint | null => {
  let mantissa = numberText;
  let exponent = 0;
  const e = numberText.search(/[eE]/);
  if (e >= 0) {
    exponent = Number(numberText.slice(e + 1));
    if (!Number.isInteger(exponent)) return null;
    mantissa = numberText.slice(0, e);
  }
  const negative = mantissa.startsWith("-");
  const [whole, fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  exponent += digits.length - significant.length - fraction.length;
  if (significant === "") return BigInt(0);
  if (exponent < 0 || significant.length + exponent > 16) return null;
  const n = BigInt(`${significant}${"0".repeat(exponent)}`);
  if (n > MAX_SAFE_INTEGER) return null;
  return negative ? -n : n;
};

const memberOf = (raw: string, key: string) => rawObjectMembers(raw)?.get(key);

// The Mcp-Param-* headers a 2026-07-28 server expects for a call's arguments. A value that is missing, null or of
// another type is left out, as the specification says; every one is left out when one is too large, so the call isn't
// sent again with only some of them and refused the same way.
export const paramHeadersFor = (
  tool: TMcpTool | undefined,
  rawArguments: string | undefined,
  substitutions: TResolvedService["substitutions"]
): Record<string, string> | null => {
  if (!tool?.headers.length || !rawArguments) return null;
  try {
    JSON.parse(rawArguments);
  } catch {
    return null;
  }
  const out: Record<string, string> = {};
  let total = 0;
  for (const header of tool.headers) {
    let raw: string | undefined = rawArguments;
    for (const step of header.path) {
      raw = raw.trimStart().startsWith("{") ? memberOf(raw, step) : undefined;
      if (raw === undefined) break;
    }
    if (raw === undefined) {
      continue;
    }
    const value = JSON.parse(raw) as unknown;
    let encoded: string;
    if (typeof value === "string") {
      let substituted = value;
      for (const sub of substitutions) {
        if (sub.surfaces.includes(SURFACE.body) && sub.placeholder) {
          const replaced = replaceWithinLimit(substituted, sub.placeholder, sub.value, MAX_PARAM_HEADER_BYTES);
          if (!replaced.ok) return null;
          substituted = replaced.value;
        }
      }
      if (Buffer.byteLength(substituted) > MAX_PARAM_HEADER_BYTES) return null;
      encoded = encodeMcpHeaderValue(substituted);
    } else if (typeof value === "boolean") {
      encoded = String(value);
    } else if (typeof value === "number") {
      const n = safeJsonInteger(raw.trim());
      if (n === null) {
        continue;
      }
      encoded = n.toString();
    } else {
      continue;
    }
    const size = "Mcp-Param-".length + header.name.length + encoded.length;
    total += size;
    if (size > MAX_PARAM_HEADER_BYTES || total > MAX_PARAM_HEADERS_BYTES) return null;
    out[header.name] = encoded;
  }
  return out;
};
