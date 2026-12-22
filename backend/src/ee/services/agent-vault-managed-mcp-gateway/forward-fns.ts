import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import { AgentVaultCredentialType } from "../agent-vault/agent-vault-enums";
import { POLICY_TEXT } from "./texts";

// The CLI's forward pipeline (policy.go, rewrite.go, upstream_auth.go) for the one kind of request the managed MCP
// gateway sends: a JSON-RPC POST to a service's MCP server.

const MAX_BODY_REWRITE = 10 * 1024 * 1024;
const MAX_LOGGED_PATH = 2048;
const MAX_REPORTED_SCOPES = 50;
const MAX_REPORTED_SCOPE_LENGTH = 256;

export const SURFACE = { path: "path", query: "query", header: "header", body: "body" } as const;

export const truncateLogged = (value: string, limit: number) =>
  value.length > limit ? `${value.slice(0, limit)}...[truncated]` : value;

export const truncatePath = (path: string) => truncateLogged(path, MAX_LOGGED_PATH);

const unhex = (c: string) => /^[0-9a-fA-F]$/.test(c);

// An escape that decodes to something a server could route on differently is refused outright.
const hasUnsafeEscape = (escaped: string) => {
  const decoded: number[] = [];
  let sawEscape = false;
  for (let i = 0; i < escaped.length; i += 1) {
    if (escaped[i] !== "%") {
      decoded.push(...Buffer.from(escaped[i], "utf8"));
      continue;
    }
    if (i + 2 >= escaped.length || !unhex(escaped[i + 1]) || !unhex(escaped[i + 2])) return true;
    const b = parseInt(escaped.slice(i + 1, i + 3), 16);
    if (b < 0x20 || b === 0x7f || [0x2e, 0x2f, 0x5c, 0x3b, 0x25].includes(b)) return true;
    decoded.push(b);
    sawEscape = true;
    i += 2;
  }
  if (!sawEscape) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(decoded));
    return false;
  } catch {
    return true;
  }
};

const decodeBenignEscapes = (segment: string) =>
  segment.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

const isDotSegment = (segment: string) => segment !== "" && /^[. ]+$/.test(segment);

export const isAmbiguousPath = (escaped: string) =>
  /[;\\]/.test(escaped) ||
  hasUnsafeEscape(escaped) ||
  escaped.split("/").some((segment) => isDotSegment(decodeBenignEscapes(segment))) ||
  escaped.includes("//");

export const matchesPrefix = (escaped: string, prefixes: string[]) =>
  prefixes.some((prefix) => {
    if (prefix === "/") return true;
    if (!escaped.startsWith(prefix)) return false;
    const rest = escaped.slice(prefix.length);
    return rest === "" || rest[0] === "/";
  });

export const pathAllowed = (escaped: string, prefixes: string[]) =>
  !isAmbiguousPath(escaped) && matchesPrefix(escaped, prefixes);

// Judged on the decoded path, the form the service's own escaping of a substituted value is invisible in.
const pathAllowedAfterSubstitution = (escaped: string, decoded: string, prefixes: string[]) => {
  if (/[;\\]/.test(decoded) || decoded.includes("//")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(decoded)) return false;
  if (decoded.split("/").some((segment) => segment === "." || segment === "..")) return false;
  return matchesPrefix(escaped, prefixes);
};

// The service's own refusals, before anything is sent: what an owner can fix first, then the method and path rules.
export const checkServicePolicy = (
  svc: TResolvedService,
  escapedPath: string,
  { maskingUnavailable }: { maskingUnavailable: boolean }
): string | null => {
  if (maskingUnavailable || svc.responseMaskingUnavailable) return POLICY_TEXT.maskingUnavailable(svc);
  if (svc.credentialRemoved) return POLICY_TEXT.credentialRemoved(svc);
  if (svc.credentialNotConnected) return POLICY_TEXT.credentialNotConnected(svc);
  if (svc.personalValuesMissing) return POLICY_TEXT.personalValuesMissing(svc);
  if (svc.allowedMethods && !svc.allowedMethods.some((method) => method.toUpperCase() === "POST")) {
    return POLICY_TEXT.methodNotAllowed(svc, "POST");
  }
  if (svc.allowedPathPrefixes?.length && !pathAllowed(escapedPath, svc.allowedPathPrefixes)) {
    return POLICY_TEXT.pathNotAllowed(svc, truncatePath(escapedPath));
  }
  return null;
};

// The input unchanged (and false) when the expansion would exceed the limit, so a short placeholder mapped to a long
// secret can't balloon memory.
export const replaceWithinLimit = (s: string, old: string, replacement: string, limit = MAX_BODY_REWRITE) => {
  const count = s.split(old).length - 1;
  if (count === 0) return { value: s, ok: true };
  if (Buffer.byteLength(s) + count * (Buffer.byteLength(replacement) - Buffer.byteLength(old)) > limit) {
    return { value: s, ok: false };
  }
  return { value: s.split(old).join(replacement), ok: true };
};

const upperPercentEscapes = (s: string) => s.replace(/%([0-9a-fA-F]{2})/g, (match) => match.toUpperCase());

// Go's url.QueryEscape, with a space as %20 rather than +.
const queryValueEscape = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export const injectCredential = (headers: Record<string, string>, credential: TResolvedService["credential"]) => {
  if (credential.type === AgentVaultCredentialType.Bearer) {
    const name = (credential.headerName || "Authorization").toLowerCase();
    // eslint-disable-next-line no-param-reassign
    headers[name] = credential.headerPrefix ? `${credential.headerPrefix} ${credential.value}` : credential.value;
    return true;
  }
  if (credential.type === AgentVaultCredentialType.Basic) {
    // eslint-disable-next-line no-param-reassign
    headers.authorization = `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`;
    return true;
  }
  return false;
};

export type TOutboundRequest = {
  url: URL;
  // Lowercase names.
  headers: Record<string, string>;
  body: string;
};

// Substitutions first, so a real value written in can never itself be rewritten; then custom headers; the credential
// last, so a custom header naming the credential's own header loses to it. Returns the surfaces that changed, whether
// anything was brokered, and a refusal for a substituted path the service's rules don't allow.
export const applyBrokering = (svc: TResolvedService, request: TOutboundRequest) => {
  const changed = new Set<string>();
  svc.substitutions.forEach((sub) => {
    if (!sub.placeholder) return;
    const surfaces = new Set(sub.surfaces);
    if (surfaces.has(SURFACE.path)) {
      let escaped = request.url.pathname;
      let needle = sub.placeholder;
      if (!escaped.includes(needle)) {
        needle = upperPercentEscapes(encodeURI(sub.placeholder));
        escaped = upperPercentEscapes(escaped);
      }
      if (escaped.includes(needle)) {
        const replaced = replaceWithinLimit(escaped, needle, encodeURIComponent(sub.value));
        if (replaced.ok) {
          request.url.pathname = replaced.value;
          changed.add(SURFACE.path);
        }
      }
    }
    if (surfaces.has(SURFACE.query)) {
      let rawQuery = request.url.search.replace(/^\?/, "");
      let needle = sub.placeholder;
      if (!rawQuery.includes(needle)) {
        needle = queryValueEscape(sub.placeholder);
        rawQuery = upperPercentEscapes(rawQuery);
      }
      if (rawQuery.includes(needle)) {
        const replaced = replaceWithinLimit(rawQuery, needle, queryValueEscape(sub.value));
        if (replaced.ok) {
          request.url.search = replaced.value;
          changed.add(SURFACE.query);
        }
      }
    }
    if (surfaces.has(SURFACE.header)) {
      Object.entries(request.headers).forEach(([name, value]) => {
        if (!value.includes(sub.placeholder)) return;
        const replaced = replaceWithinLimit(value, sub.placeholder, sub.value);
        if (replaced.ok) {
          request.headers[name] = replaced.value;
          changed.add(SURFACE.header);
        }
      });
    }
    if (surfaces.has(SURFACE.body) && request.body.includes(sub.placeholder)) {
      const replaced = replaceWithinLimit(request.body, sub.placeholder, sub.value);
      if (replaced.ok) {
        request.body = replaced.value;
        changed.add(SURFACE.body);
      }
    }
  });

  let brokered = svc.customHeaders.length > 0;
  svc.customHeaders.forEach((header) => {
    const name = header.name.toLowerCase();
    // The gateway's own protocol headers, and the framing Node writes itself, are never replaced.
    if (
      [
        "accept",
        "content-type",
        "accept-encoding",
        "content-length",
        "host",
        "connection",
        "transfer-encoding"
      ].includes(name) ||
      name.startsWith("mcp-")
    ) {
      return;
    }
    let value = header.prefix ? `${header.prefix} ${header.value}` : header.value;
    svc.substitutions.forEach((sub) => {
      if (!sub.surfaces.includes(SURFACE.header) || !sub.placeholder) return;
      const replaced = replaceWithinLimit(value, sub.placeholder, sub.value);
      if (replaced.ok && replaced.value !== value) {
        value = replaced.value;
        changed.add(SURFACE.header);
      }
    });
    request.headers[name] = value;
  });

  if (injectCredential(request.headers, svc.credential)) brokered = true;
  if (changed.size > 0) brokered = true;

  let refusal: string | null = null;
  if (svc.allowedPathPrefixes?.length && changed.has(SURFACE.path)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(request.url.pathname);
    } catch {
      decoded = "\u0000";
    }
    if (!pathAllowedAfterSubstitution(request.url.pathname, decoded, svc.allowedPathPrefixes)) {
      refusal = POLICY_TEXT.substitutedPathNotAllowed(svc);
    }
  }
  return { brokered, refusal };
};

// Only an OAuth token Infisical issued can be refreshed when the server rejects it.
export const isRefreshableCredential = (credential: TResolvedService["credential"]) =>
  credential.type === AgentVaultCredentialType.Bearer && credential.source === AgentVaultCredentialType.OAuth;

const isTokenChar = (c: string) => /^[A-Za-z0-9!#$%&'*+\-.^_`|~]$/.test(c);

// The auth-params of the Bearer challenges in WWW-Authenticate (RFC 9110 section 11.6.1), names lowercased, first
// occurrence kept. Params of other schemes are skipped.
export const bearerChallengeParams = (values: string[]) => {
  const params: Record<string, string> = {};
  values.forEach((value) => {
    let inBearer = false;
    let i = 0;
    while (i < value.length) {
      while (i < value.length && (value[i] === " " || value[i] === "\t" || value[i] === ",")) i += 1;
      const start = i;
      while (i < value.length && isTokenChar(value[i])) i += 1;
      if (i === start) {
        i += 1;
        continue;
      }
      const name = value.slice(start, i);
      let j = i;
      while (j < value.length && (value[j] === " " || value[j] === "\t")) j += 1;
      if (j >= value.length || value[j] !== "=") {
        inBearer = name.toLowerCase() === "bearer";
        continue;
      }
      i = j + 1;
      while (i < value.length && (value[i] === " " || value[i] === "\t")) i += 1;
      let paramValue = "";
      if (value[i] === '"') {
        i += 1;
        while (i < value.length && value[i] !== '"') {
          if (value[i] === "\\" && i + 1 < value.length) i += 1;
          paramValue += value[i];
          i += 1;
        }
        i += 1;
      } else {
        const valueStart = i;
        while (i < value.length && isTokenChar(value[i])) i += 1;
        paramValue = value.slice(valueStart, i);
      }
      const key = name.toLowerCase();
      if (inBearer && !(key in params)) params[key] = paramValue;
    }
  });
  return params;
};

export const insufficientScopeChallenge = (status: number, wwwAuthenticate: string[]) => {
  if (status !== 403) return null;
  const params = bearerChallengeParams(wwwAuthenticate);
  return params.error === "insufficient_scope" ? params : null;
};

export const challengedScopes = (raw: string | undefined) =>
  (raw ?? "")
    .split(/\s+/)
    .filter((scope) => scope && scope.length <= MAX_REPORTED_SCOPE_LENGTH)
    .slice(0, MAX_REPORTED_SCOPES);
