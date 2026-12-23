import { lookup as dnsLookup, LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import net, { LookupFunction } from "node:net";
import tls from "node:tls";

import { AxiosRequestConfig } from "axios";
import { isIP } from "net";
import dns from "node:dns/promises";

import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";
import { recordSafeRequestAgentEvictionMetric } from "@app/lib/telemetry/metrics";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { BadRequestError } from "../errors";
import { isPrivateIp } from "../ip/ipRange";
import { AGENT_CACHE_MAX, agentCache } from "./agent-pool";

// Exported so a caller can tell this refusal, which retrying never fixes, from a failure that might pass.
export const PRIVATE_ADDRESS_REFUSED_MESSAGE = "Local IPs not allowed as URL";

const formatEntries = (entries: LookupAddress[]) => entries.map((e) => `${e.family}:${e.address}`).join(",");

export type TValidatedHost = {
  hostname: string;
  entries: LookupAddress[];
};

type SafeRequestSharedOptions = {
  allowPrivateIps?: boolean;
  // Refuse internal addresses even when ALLOW_INTERNAL_IP_CONNECTIONS is on, for URLs an anonymous caller chose
  requirePublicAddress?: boolean;
  // Resolves the host instead of dns.lookup, which runs on libuv's small thread pool with no timeout. Opt-in, for
  // callers that need lookups bounded in time (the managed MCP gateway).
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
  // Reuse a lookup of Infisical's own hosts this recent, for a caller on a hot path.
  reservedIpsMaxAgeMs?: number;
};

// Validates the URL and resolves its IPs in a single DNS lookup. Returning the
// resolved entries lets the caller pin the connection to the same IPs that
// passed validation, closing the rebinding window between validate and connect.
export const validateAndPinUrl = async (
  url: string,
  options?: SafeRequestSharedOptions
): Promise<TValidatedHost | undefined> => {
  const appCfg = getConfig();

  if (options?.allowPrivateIps) return undefined;
  if (appCfg.isDevelopmentMode) return undefined;

  const allowInternalIps = appCfg.ALLOW_INTERNAL_IP_CONNECTIONS && !options?.requirePublicAddress;

  const validUrl = new URL(url);

  if (validUrl.username || validUrl.password) {
    logger.warn(`safeRequest: rejecting URL with embedded credentials [hostname=${validUrl.hostname}]`);
    throw new BadRequestError({ message: "URLs with user credentials (e.g., user:pass@) are not allowed" });
  }

  // `new URL()` preserves both IPv6 brackets (e.g. "[::1]") and trailing
  // FQDN dots (e.g. "localhost."). Strip both so isIP / dns.lookup / the
  // literal-hostname check all see a clean form.
  let rawHost = validUrl.hostname;
  if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
    rawHost = rawHost.slice(1, -1);
  }
  if (rawHost.endsWith(".")) {
    rawHost = rawHost.slice(0, -1);
  }

  let entries: LookupAddress[];
  if (isIP(rawHost)) {
    entries = [{ address: rawHost, family: isIP(rawHost) }];
  } else {
    if (!allowInternalIps && (rawHost === "localhost" || rawHost === "host.docker.internal")) {
      logger.warn(`safeRequest: rejecting literal local hostname [hostname=${rawHost}]`);
      throw new BadRequestError({ message: PRIVATE_ADDRESS_REFUSED_MESSAGE });
    }
    const lookups = options?.resolve ? await options.resolve(rawHost) : await dns.lookup(rawHost, { all: true });

    if (!lookups || lookups.length === 0) {
      logger.warn(`safeRequest: DNS returned no addresses [hostname=${rawHost}]`);
      throw new BadRequestError({ message: "Could not resolve hostname to any IP address" });
    }
    entries = lookups;
  }

  const isInternalIp = entries.some((e) => isPrivateIp(e.address));
  if (isInternalIp && !allowInternalIps) {
    logger.warn(`safeRequest: rejecting private/internal IP [hostname=${rawHost}] [entries=${formatEntries(entries)}]`);
    throw new BadRequestError({ message: PRIVATE_ADDRESS_REFUSED_MESSAGE });
  }

  // Block Infisical's own infrastructure (DB, Redis, etc.).
  await verifyHostInputValidity({
    host: rawHost,
    isGateway: false,
    isDynamicSecret: false,
    preResolvedIps: entries.map((e) => e.address),
    reservedIpsMaxAgeMs: options?.reservedIpsMaxAgeMs
  });

  logger.debug(`safeRequest: validated and pinned [hostname=${rawHost}] [entries=${formatEntries(entries)}]`);

  return { hostname: rawHost, entries };
};

type TLookupOneCallback = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;
type TLookupAllCallback = (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void;

const notFoundError = (hostname: string): NodeJS.ErrnoException => {
  const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as NodeJS.ErrnoException & { hostname?: string };
  err.code = "ENOTFOUND";
  err.errno = -3008;
  err.syscall = "getaddrinfo";
  err.hostname = hostname;
  return err;
};

// v4-first ordering so Happy Eyeballs races a healthy v4 path before falling
// through to v6 after autoSelectFamilyAttemptTimeout.
const sortV4First = (entries: LookupAddress[]): LookupAddress[] => entries.slice().sort((a, b) => a.family - b.family);

const pickPreferredEntry = (entries: LookupAddress[]): LookupAddress =>
  entries.find((e) => e.family === 4) ?? entries[0];

// dns.lookup-shaped function that always returns the pre-validated IPs.
// Installed on an http(s).Agent so connect-time DNS cannot land on a different
// IP than the one validation approved. With answerEveryName, every name gets them.
const makePinnedLookup = (
  { hostname: validatedHostname, entries }: TValidatedHost,
  answerEveryName = false
): LookupFunction =>
  ((hostname: string, optionsOrCb: unknown, maybeCb?: unknown) => {
    if (!answerEveryName && (hostname.endsWith(".") ? hostname.slice(0, -1) : hostname) !== validatedHostname) {
      (dnsLookup as (...args: unknown[]) => void)(hostname, optionsOrCb, maybeCb);
      return;
    }
    if (typeof optionsOrCb === "function") {
      const first = pickPreferredEntry(entries);
      (optionsOrCb as TLookupOneCallback)(null, first.address, first.family);
      return;
    }
    const opts = (optionsOrCb ?? {}) as { all?: boolean; family?: number };

    // Fail with ENOTFOUND when a specific family is requested but unavailable,
    // rather than silently returning a different family — some endpoints only
    // work on the requested one.
    if (opts.family) {
      const filtered = entries.filter((e) => e.family === opts.family);
      if (filtered.length === 0) {
        (maybeCb as TLookupOneCallback | TLookupAllCallback)(notFoundError(hostname), null as never, 0 as never);
        return;
      }
      if (opts.all) {
        (maybeCb as TLookupAllCallback)(null, filtered);
      } else {
        const first: LookupAddress = filtered[0];
        (maybeCb as TLookupOneCallback)(null, first.address, first.family);
      }
      return;
    }

    if (opts.all) {
      (maybeCb as TLookupAllCallback)(null, sortV4First(entries));
    } else {
      const first = pickPreferredEntry(entries);
      (maybeCb as TLookupOneCallback)(null, first.address, first.family);
    }
  }) as LookupFunction;

// dns.lookup replacement that refuses internal addresses, for clients that make their own HTTP requests and
// take a lookup function but no agent we could build ahead of time (openid-client). The addresses it checks are
// the ones the socket connects to, so DNS cannot answer differently between the check and the connection.
// Node does not call lookup for an IP literal host, so validate those URLs (validateAndPinUrl) before the request.
export const ssrfSafeLookup = ((hostname: string, optionsOrCb: unknown, maybeCb?: unknown) => {
  const callback = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as TLookupOneCallback &
    TLookupAllCallback;
  const opts = (typeof optionsOrCb === "function" ? {} : (optionsOrCb ?? {})) as { all?: boolean; family?: number };

  dnsLookup(hostname, { ...opts, all: true }, (err, entries) => {
    if (err) {
      callback(err, null as never, 0 as never);
      return;
    }

    const appCfg = getConfig();
    const check = async () => {
      if (appCfg.isDevelopmentMode) return;
      if (!appCfg.ALLOW_INTERNAL_IP_CONNECTIONS && entries.some((e) => isPrivateIp(e.address))) {
        logger.warn(
          `ssrfSafeLookup: rejecting private/internal IP [hostname=${hostname}] [entries=${formatEntries(entries)}]`
        );
        throw new BadRequestError({ message: PRIVATE_ADDRESS_REFUSED_MESSAGE });
      }
      await verifyHostInputValidity({
        host: hostname,
        isGateway: false,
        isDynamicSecret: false,
        preResolvedIps: entries.map((e) => e.address)
      });
    };

    check().then(
      () => {
        if (opts.all) {
          callback(null, sortV4First(entries));
          return;
        }
        const first = pickPreferredEntry(entries);
        callback(null, first.address, first.family);
      },
      (checkErr: NodeJS.ErrnoException) => callback(checkErr, null as never, 0 as never)
    );
  });
}) as LookupFunction;

// Answers a driver's address request with the addresses a host check returned, so the driver connects to those
// addresses. makePinnedLookup puts IPv4 first; this keeps the order the check returned, which is the order the driver
// tried them in before.
export const lookupFromCheckedAddresses = (addresses: string[]): LookupFunction =>
  ((hostname: string, optionsOrCb: unknown, maybeCb?: unknown) => {
    const callback = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as TLookupOneCallback &
      TLookupAllCallback;
    const opts = (typeof optionsOrCb === "function" ? {} : (optionsOrCb ?? {})) as { all?: boolean; family?: number };
    const entries = addresses
      .map((address) => ({ address, family: isIP(address) }))
      .filter((entry) => !opts.family || entry.family === opts.family);

    if (entries.length === 0) {
      callback(notFoundError(hostname), null as never, 0 as never);
      return;
    }
    if (opts.all) {
      callback(null, entries);
      return;
    }
    callback(null, entries[0].address, entries[0].family);
  }) as LookupFunction;

type TBuildAgentOptions = {
  addressFamily?: 4 | 6;
  ca?: string | string[];
  rejectUnauthorized?: boolean;
  servername?: string;
  keepAlive?: boolean;
  checkServerIdentity?: https.AgentOptions["checkServerIdentity"];
  // Connections the agent opens to one address set at once; requests past it wait for one to free.
  maxSockets?: number;
};

const hasAgentCustomization = (opts: TBuildAgentOptions): boolean =>
  Boolean(opts.addressFamily) ||
  opts.rejectUnauthorized !== undefined ||
  opts.ca !== undefined ||
  opts.servername !== undefined ||
  opts.keepAlive !== undefined ||
  opts.checkServerIdentity !== undefined;

// A keepAlive agent's idle sockets keep the agent itself reachable through their
// own event listeners, so dropping the map entry frees neither: the agent is
// never collected and each pooled socket holds its fd (and the peer's connection
// slot) for the life of the process. Every eviction has to release those sockets.
//
// destroy() would ECONNRESET in-flight requests on this process-wide pool. Close
// idle sockets now and set maxFreeSockets to 0 so they close on release instead.
const releaseEvictedAgent = (agent: http.Agent | https.Agent) => {
  // eslint-disable-next-line no-param-reassign -- releasing the agent is the whole point
  agent.maxFreeSockets = 0;
  Object.values(agent.freeSockets).forEach((sockets) => sockets?.forEach((socket) => socket.destroy()));
  if (!Object.keys(agent.sockets).length) agent.destroy();
};

const hostnameFromCacheKey = (key: string) => key.split("|")[1] || "unknown";

const EVICTION_WARN_INTERVAL_MS = 60_000;

type TAgentPool = {
  name: string;
  cache: Map<string, http.Agent | https.Agent>;
  max: number;
  // Only the shared pool feeds the eviction metric, whose alarms are tuned to it.
  countsEvictions: boolean;
  evictionsSinceLastWarn: number;
  lastEvictionWarnAt: number;
};

const sharedAgentPool: TAgentPool = {
  name: "shared",
  cache: agentCache,
  max: AGENT_CACHE_MAX,
  countsEvictions: true,
  evictionsSinceLastWarn: 0,
  lastEvictionWarnAt: 0
};

// openSafeHttpsStream's own agents. Its callers reach hosts tenants choose, resolved fresh on every call, so a host
// behind a CDN yields a new address set, and a new agent, again and again. Kept apart so that churn evicts only its
// own agents and never the ones secret syncs and app connections keep warm in the shared pool.
export const STREAM_AGENT_CACHE_MAX = 200;
const streamAgentPool: TAgentPool = {
  name: "stream",
  cache: new Map<string, http.Agent | https.Agent>(),
  max: STREAM_AGENT_CACHE_MAX,
  countsEvictions: false,
  evictionsSinceLastWarn: 0,
  lastEvictionWarnAt: 0
};

export const getStreamAgentPoolStats = () => ({ size: streamAgentPool.cache.size, max: streamAgentPool.max });

const evictLeastRecentlyUsedAgents = (pool: TAgentPool) => {
  while (pool.cache.size >= pool.max) {
    const oldest = pool.cache.entries().next();
    if (oldest.done) return;
    const [key, agent] = oldest.value;
    pool.cache.delete(key);
    releaseEvictedAgent(agent);
    if (pool.countsEvictions) recordSafeRequestAgentEvictionMetric();

    // eslint-disable-next-line no-param-reassign
    pool.evictionsSinceLastWarn += 1;
    const now = Date.now();
    if (now - pool.lastEvictionWarnAt >= EVICTION_WARN_INTERVAL_MS) {
      logger.warn(
        `safeRequest: agent pool at capacity, evicting least recently used [pool=${pool.name}] [cacheSize=${pool.cache.size}] [max=${pool.max}] [evictionsSinceLastWarn=${pool.evictionsSinceLastWarn}] [evictedHostname=${hostnameFromCacheKey(key)}]`
      );
      // eslint-disable-next-line no-param-reassign
      pool.lastEvictionWarnAt = now;
      // eslint-disable-next-line no-param-reassign
      pool.evictionsSinceLastWarn = 0;
    }
  }
};

const buildAgentCacheKey = (
  validated: TValidatedHost | undefined,
  protocol: string,
  opts: TBuildAgentOptions
): string => {
  const ipSet = validated
    ? validated.entries
        .map((e) => `${e.family}:${e.address}`)
        .sort()
        .join(",")
    : "";
  const caKey = Array.isArray(opts.ca) ? opts.ca.join("|") : (opts.ca ?? "");
  return [
    protocol,
    validated?.hostname ?? "",
    ipSet,
    opts.addressFamily ?? "",
    opts.keepAlive ?? "",
    opts.rejectUnauthorized ?? "",
    opts.servername ?? "",
    opts.maxSockets ?? "",
    caKey
  ].join("|");
};

const constructAgent = (
  validated: TValidatedHost | undefined,
  protocol: string,
  opts: TBuildAgentOptions
): http.Agent | https.Agent => {
  const isHttps = protocol === "https:";
  const lookup = validated ? makePinnedLookup(validated) : undefined;
  // Default keepAlive: true so cached agents reuse connections.
  const baseOpts: http.AgentOptions = {
    keepAlive: opts.keepAlive ?? true,
    keepAliveMsecs: 1000,
    maxSockets: opts.maxSockets ?? 50,
    maxFreeSockets: 10,
    family: opts.addressFamily,
    lookup,
    // Happy Eyeballs: race v4 and v6 so a healthy family wins regardless of
    // resolver / lookup ordering. 250ms is Node's default.
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 250
  };

  if (isHttps) {
    const httpsOpts: https.AgentOptions = {
      ...baseOpts,
      ...(opts.ca !== undefined && { ca: opts.ca }),
      ...(opts.rejectUnauthorized !== undefined && { rejectUnauthorized: opts.rejectUnauthorized }),
      ...(opts.servername !== undefined && getTlsServerNameOptions(opts.servername)),
      ...(opts.checkServerIdentity !== undefined && { checkServerIdentity: opts.checkServerIdentity })
    };
    return new https.Agent(httpsOpts);
  }
  return new http.Agent(baseOpts);
};

const buildPinnedAgent = (
  validated: TValidatedHost | undefined,
  protocol: string,
  opts: TBuildAgentOptions = {},
  pool: TAgentPool = sharedAgentPool
): http.Agent | https.Agent | undefined => {
  // Nothing to pin and no other customization — fall through to Axios's
  // default agent.
  if (!validated && !hasAgentCustomization(opts)) return undefined;

  // Function-valued options can't be fingerprinted; bypass the cache.
  if (opts.checkServerIdentity) {
    return constructAgent(validated, protocol, opts);
  }

  const cacheKey = buildAgentCacheKey(validated, protocol, opts);
  const cached = pool.cache.get(cacheKey);
  if (cached) {
    // Re-insert so the map's insertion order tracks recency of use.
    pool.cache.delete(cacheKey);
    pool.cache.set(cacheKey, cached);
    logger.debug(`safeRequest: pinned agent cache hit [hostname=${validated?.hostname ?? "n/a"}]`);
    return cached;
  }

  evictLeastRecentlyUsedAgents(pool);

  const agent = constructAgent(validated, protocol, opts);
  pool.cache.set(cacheKey, agent);
  logger.debug(
    `safeRequest: pinned agent cache miss, built new agent [hostname=${validated?.hostname ?? "n/a"}] [cacheSize=${pool.cache.size}]`
  );
  return agent;
};

type TBuildSsrfSafeAgentOptions = {
  allowPrivateIps?: boolean;
  addressFamily?: 4 | 6;
  ca?: string | string[];
  rejectUnauthorized?: boolean;
  servername?: string;
  keepAlive?: boolean;
  checkServerIdentity?: https.AgentOptions["checkServerIdentity"];
};

// Builds an SSRF-safe http(s).Agent for a URL, pinning DNS to the validated
// IPs and forwarding ca / rejectUnauthorized / servername to TLS. Use when
// handing an agent to a third-party client that doesn't go through Axios;
// safeRequest handles the Axios case directly.
export const buildSsrfSafeAgent = async (
  url: string,
  options: TBuildSsrfSafeAgentOptions = {}
): Promise<http.Agent | https.Agent | undefined> => {
  const { allowPrivateIps, addressFamily, ca, rejectUnauthorized, servername, keepAlive, checkServerIdentity } =
    options;
  const validated = await validateAndPinUrl(url, { allowPrivateIps });
  const { protocol } = new URL(url);
  return buildPinnedAgent(validated, protocol, {
    addressFamily,
    ca,
    rejectUnauthorized,
    servername,
    keepAlive,
    checkServerIdentity
  });
};

// Same as buildSsrfSafeAgent, but always builds a new agent instead of returning a
// cached one. Use it for clients that destroy their agent on close (such as
// @clickhouse/client), which would otherwise tear down a pool other requests share.
export const buildUncachedSsrfSafeAgent = async (
  url: string,
  options: TBuildSsrfSafeAgentOptions = {}
): Promise<http.Agent | https.Agent> => {
  const { allowPrivateIps, ...agentOptions } = options;
  const validated = await validateAndPinUrl(url, { allowPrivateIps });
  return constructAgent(validated, new URL(url).protocol, agentOptions);
};

export type TSsrfSafeUrl = {
  url: string;
  checkServerIdentity?: NonNullable<tls.ConnectionOptions["checkServerIdentity"]>;
};

const DEFAULT_PORTS: Record<string, number> = { "ldap:": 389, "ldaps:": 636, "http:": 80, "https:": 443 };
const REACHABILITY_PROBE_TIMEOUT_MS = 10_000;

// Connecting by name, Node tries each address in turn until one answers. A URL holding one IP loses that, so
// when the name has several validated addresses, connect to them the same way (only these addresses) and
// keep the one that answers. If none does, the client's own connection reports the error.
const pickReachableEntry = (validated: TValidatedHost, port: number) =>
  new Promise<LookupAddress>((resolve) => {
    const fallback = pickPreferredEntry(validated.entries);
    const socket = net.connect({
      host: validated.hostname,
      port,
      // The reachability probe connects only to the checked addresses
      lookup: makePinnedLookup(validated, true),
      autoSelectFamily: true
    });
    let timer: NodeJS.Timeout | undefined;
    const finish = (entry: LookupAddress) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(entry);
    };
    timer = setTimeout(() => finish(fallback), REACHABILITY_PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(validated.entries.find((e) => e.address === socket.remoteAddress) ?? fallback));
    socket.once("error", () => finish(fallback));
  });

// For clients that take the host name and, separately, the address to connect to (smbclient and rpcclient take -I):
// one of the validated addresses, preferring one that answers on the port when there are several.
export const pickValidatedAddress = async (validated: TValidatedHost, port: number): Promise<string> => {
  const entry =
    validated.entries.length > 1 ? await pickReachableEntry(validated, port) : pickPreferredEntry(validated.entries);
  return entry.address;
};

// For clients that resolve the URL's host themselves when they connect and accept no lookup function or agent
// (ldapjs): put one of the validated IPs in the URL, so a second DNS answer cannot redirect the connection.
// The certificate is still checked against the original name through checkServerIdentity. servername is left
// alone on purpose: setting it would start sending SNI on connections that send none today.
export const buildUrlForValidatedHost = async (url: string, validated: TValidatedHost): Promise<TSsrfSafeUrl> => {
  if (isIP(validated.hostname) || !validated.entries.length) return { url };

  const pinnedUrl = new URL(url);
  const port = Number(pinnedUrl.port) || DEFAULT_PORTS[pinnedUrl.protocol];
  const entry =
    validated.entries.length > 1 && port
      ? await pickReachableEntry(validated, port)
      : pickPreferredEntry(validated.entries);
  pinnedUrl.hostname = entry.family === 6 ? `[${entry.address}]` : entry.address;

  const { hostname } = validated;
  return {
    url: pinnedUrl.toString(),
    checkServerIdentity: (_host, cert) => tls.checkServerIdentity(hostname, cert)
  };
};

export const buildSsrfSafeUrl = async (url: string, options?: SafeRequestSharedOptions): Promise<TSsrfSafeUrl> => {
  const validated = await validateAndPinUrl(url, options);
  return validated ? buildUrlForValidatedHost(url, validated) : { url };
};

type TSharedHttpsAgentOptions = {
  ca?: string;
  rejectUnauthorized: boolean;
  servername?: string;
};

// A pooled https.Agent for callers that customize TLS (custom CA, SNI, verification
// toggle) but cannot go through `safeRequest` (gateway paths, for example)
//
// The point of pooling here is that building one per request re-parses the CA into a
// fresh OpenSSL trust store and forces a full TLS handshake every time, with no session
// reuse: an agent's TLS session cache is per-agent.
export const getSharedHttpsAgent = (options: TSharedHttpsAgentOptions): https.Agent =>
  buildPinnedAgent(undefined, "https:", options) as https.Agent;

type TSafeRequestExtras = SafeRequestSharedOptions & {
  // Skip an ambient HTTP(S)_PROXY for this request even when SAFE_REQUEST_FORCE_DIRECT_EGRESS is off, for callers
  // whose previous transport never used one
  forceDirectEgress?: boolean;
  addressFamily?: 4 | 6;
  ca?: string | string[];
  rejectUnauthorized?: boolean;
  servername?: string;
};

type TSafeRequestConfig = Omit<
  AxiosRequestConfig,
  "httpAgent" | "httpsAgent" | "maxRedirects" | "proxy" | "url" | "method"
>;

type TSafeRequestFullConfig = Omit<AxiosRequestConfig, "httpAgent" | "httpsAgent" | "maxRedirects" | "proxy"> & {
  url: string;
} & TSafeRequestExtras;

// Mirrors Axios's path-preserving slash join so the URL we validate matches
// the URL Axios actually requests. `new URL(url, base)` would replace the
// base path instead.
const combineURLs = (baseURL: string, relativeURL: string): string => {
  if (!relativeURL) return baseURL.replace(/\/+$/, "");
  return `${baseURL.replace(/\/+$/, "")}/${relativeURL.replace(/^\/+/, "")}`;
};

const isAbsoluteURL = (url: string): boolean => /^([a-z][a-z\d+\-.]*:)?\/\//i.test(url);

const resolveBaseUrl = (url: string, baseURL?: string): string => {
  if (!baseURL || isAbsoluteURL(url)) return url;
  return combineURLs(baseURL, url);
};

const logDispatch = (method: string, effectiveUrl: string, validated: TValidatedHost | undefined) => {
  const pinned = validated ? formatEntries(validated.entries) : "none";
  logger.debug(
    `safeRequest: dispatching [method=${method}] [url=${sanitizeUrlForLog(effectiveUrl)}] [pinned=${pinned}]`
  );
};

const dispatch = async <T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  data: unknown,
  options: TSafeRequestConfig & TSafeRequestExtras = {}
) => {
  const {
    allowPrivateIps,
    requirePublicAddress,
    addressFamily,
    ca,
    rejectUnauthorized,
    servername,
    forceDirectEgress,
    ...axiosOpts
  } = options;
  const appCfg = getConfig();
  const effectiveUrl = resolveBaseUrl(url, axiosOpts.baseURL);
  const validated = await validateAndPinUrl(effectiveUrl, { allowPrivateIps, requirePublicAddress });
  const { protocol } = new URL(effectiveUrl);
  const agent = buildPinnedAgent(validated, protocol, { addressFamily, ca, rejectUnauthorized, servername });
  logDispatch(method, effectiveUrl, validated);

  return request.request<T>({
    ...axiosOpts,
    method,
    url,
    ...(data !== undefined && { data }),
    maxRedirects: 0,
    // Force direct egress so an ambient HTTP(S)_PROXY can't route around the
    // pinned agent (the proxy would re-resolve the target, defeating the pin).
    ...((appCfg.SAFE_REQUEST_FORCE_DIRECT_EGRESS || forceDirectEgress) && { proxy: false as const }),
    httpAgent: protocol === "http:" ? (agent as http.Agent | undefined) : undefined,
    httpsAgent: protocol === "https:" ? (agent as https.Agent | undefined) : undefined
  });
};

const dispatchFull = async <T>(config: TSafeRequestFullConfig) => {
  const {
    allowPrivateIps,
    requirePublicAddress,
    addressFamily,
    ca,
    rejectUnauthorized,
    servername,
    forceDirectEgress,
    url,
    ...axiosOpts
  } = config;
  const appCfg = getConfig();
  const effectiveUrl = resolveBaseUrl(url, axiosOpts.baseURL);
  const validated = await validateAndPinUrl(effectiveUrl, { allowPrivateIps, requirePublicAddress });
  const { protocol } = new URL(effectiveUrl);
  const agent = buildPinnedAgent(validated, protocol, { addressFamily, ca, rejectUnauthorized, servername });
  logDispatch(axiosOpts.method ?? "GET", effectiveUrl, validated);

  return request.request<T>({
    ...axiosOpts,
    url,
    maxRedirects: 0,
    // Force direct egress so an ambient HTTP(S)_PROXY can't route around the
    // pinned agent (the proxy would re-resolve the target, defeating the pin).
    ...((appCfg.SAFE_REQUEST_FORCE_DIRECT_EGRESS || forceDirectEgress) && { proxy: false as const }),
    httpAgent: protocol === "http:" ? (agent as http.Agent | undefined) : undefined,
    httpsAgent: protocol === "https:" ? (agent as https.Agent | undefined) : undefined
  });
};

// HTTP client that validates the URL, pins the connection to the validated
// IPs, and disables redirects. `T` defaults to `any` to mirror Axios's
// `request.get` / `request.post` defaults.
export const safeRequest = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get: <T = any>(url: string, options?: TSafeRequestConfig & TSafeRequestExtras) =>
    dispatch<T>("GET", url, undefined, options),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  post: <T = any>(url: string, data: unknown, options?: TSafeRequestConfig & TSafeRequestExtras) =>
    dispatch<T>("POST", url, data, options),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  put: <T = any>(url: string, data: unknown, options?: TSafeRequestConfig & TSafeRequestExtras) =>
    dispatch<T>("PUT", url, data, options),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  patch: <T = any>(url: string, data: unknown, options?: TSafeRequestConfig & TSafeRequestExtras) =>
    dispatch<T>("PATCH", url, data, options),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete: <T = any>(url: string, options?: TSafeRequestConfig & TSafeRequestExtras) =>
    dispatch<T>("DELETE", url, undefined, options),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  request: <T = any>(config: TSafeRequestFullConfig) => dispatchFull<T>(config)
};

// jwks-rsa's own default. A fetcher replaces jwks-rsa's request, so its timeout option no longer applies.
const DEFAULT_JWKS_FETCH_TIMEOUT_MS = 30_000;

// jwks-rsa parses the JWKS URL with the legacy url.parse, which can read a host differently from the WHATWG
// parser the checks use (http://127.0.0.1%61.example is 127.0.0.1a.example to one and 127.0.0.1 to the other),
// so a requestAgent pinned to the checked host does not stop it. Give JwksClient this as its fetcher instead:
// the request goes through safeRequest and jwks-rsa never opens a connection itself. The URL is also checked
// here, so a bad one fails when the client is built.
export const buildSsrfSafeJwksFetcher = async (jwksUri: string, options: { ca?: string; timeoutMs?: number } = {}) => {
  await validateAndPinUrl(jwksUri);
  return async (uri: string) => {
    const { data } = await safeRequest.get<{ keys: unknown[] }>(uri, {
      ca: options.ca,
      // jwks-rsa's own request never used a proxy, and a proxy resolves the host itself, which would undo the pin
      forceDirectEgress: true,
      timeout: options.timeoutMs ?? DEFAULT_JWKS_FETCH_TIMEOUT_MS,
      // jwks-rsa's own request sent no User-Agent, and some issuers' WAFs (Replit's, behind Cloudflare) refuse
      // axios's default one with a 403; false stops axios adding it
      headers: { "User-Agent": false }
    });
    return data;
  };
};

type TOpenSafeHttpsStreamOptions = {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Buffer;
  // Aborts the request and the response body, whatever stage they are at.
  signal: AbortSignal;
  // Until the TLS handshake completes; a reused connection skips it.
  connectTimeoutMs: number;
  resolve?: SafeRequestSharedOptions["resolve"];
  reservedIpsMaxAgeMs?: number;
  // An http:// URL is refused unless the caller allows it for a private address it has already checked.
  allowHttp?: boolean;
  // Connections to one host at once. Set it to the caller's own cap on concurrent requests, so a request never waits
  // for another caller's long-running one to free a connection.
  maxSockets?: number;
};

export class SafeStreamConnectTimeoutError extends Error {
  constructor() {
    super("Timed out connecting");
    this.name = "SafeStreamConnectTimeoutError";
  }
}

// One request to a URL someone outside Infisical chose, with the response handed back unread so the caller can stream
// and cap it. Pinned to the addresses that passed the private-address check, no redirects, no retries and no ambient
// proxy; the caller sets Accept-Encoding: identity so nothing it caps arrives compressed.
export const openSafeHttpsStream = async ({
  url,
  method,
  headers,
  body,
  signal,
  connectTimeoutMs,
  resolve,
  reservedIpsMaxAgeMs,
  allowHttp = false,
  maxSockets
}: TOpenSafeHttpsStreamOptions): Promise<http.IncomingMessage> => {
  const target = new URL(url);
  if (target.protocol !== "https:" && !(allowHttp && target.protocol === "http:")) {
    throw new BadRequestError({ message: "Only https:// URLs can be reached." });
  }
  const validated = await validateAndPinUrl(url, { resolve, reservedIpsMaxAgeMs });
  signal.throwIfAborted();
  // In development validateAndPinUrl pins nothing, and Node's default agent is used.
  const agent = buildPinnedAgent(validated, target.protocol, { maxSockets }, streamAgentPool);
  const send = target.protocol === "https:" ? https.request : http.request;

  return new Promise<http.IncomingMessage>((resolvePromise, reject) => {
    const req = send(target, { method, headers, agent, signal });
    let connectTimer: NodeJS.Timeout | undefined;
    // Started once the agent hands the request a socket, so time spent waiting for a free connection isn't counted
    // as a failure to connect.
    req.once("socket", (socket) => {
      connectTimer = setTimeout(() => req.destroy(new SafeStreamConnectTimeoutError()), connectTimeoutMs);
      const connected = () => clearTimeout(connectTimer);
      // A pooled connection is already open and past its handshake.
      if (!socket.connecting) connected();
      else socket.once(target.protocol === "https:" ? "secureConnect" : "connect", connected);
    });
    req.once("response", (res) => {
      clearTimeout(connectTimer);
      resolvePromise(res);
    });
    req.once("error", (err) => {
      clearTimeout(connectTimer);
      reject(err);
    });
    req.end(body);
  });
};
