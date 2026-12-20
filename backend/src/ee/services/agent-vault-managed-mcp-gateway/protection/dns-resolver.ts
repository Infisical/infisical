import { LookupAddress } from "node:dns";

import dns from "node:dns/promises";

import { createKeyedConcurrencyLimiter } from "@app/lib/concurrency/concurrency-limiter";
import { getConfig } from "@app/lib/config/env";

import { MCP_LIMITS } from "./limits";

export class McpDnsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpDnsUnavailableError";
  }
}

// c-ares, with its own timeout, rather than dns.lookup, which runs on libuv's small thread pool with none: a name server
// that never answers can't hold the pool every other lookup in the process waits on. No cache, so a name always
// resolves to what DNS says now.
const resolver = new dns.Resolver({ timeout: MCP_LIMITS.dnsTimeoutMs, tries: 1 });

// Two lookups at once per org on a pod, so one org's slow names can't queue every other org's.
const lookups = createKeyedConcurrencyLimiter({
  globalLimit: 256,
  perKeyLimit: MCP_LIMITS.dnsLookupsPerOrg,
  maxWaitMs: MCP_LIMITS.dnsWaitMs,
  maxQueueDepth: 256,
  maxTrackedKeys: 10_000,
  maxTotalInFlight: 1_024
});

const resolveBoth = async (hostname: string): Promise<LookupAddress[]> => {
  // c-ares reads no /etc/hosts, which is how internal names resolve where internal addresses are allowed.
  if (getConfig().ALLOW_INTERNAL_IP_CONNECTIONS) return dns.lookup(hostname, { all: true });
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  const addresses: LookupAddress[] = [
    ...(v4.status === "fulfilled" ? v4.value.map((address) => ({ address, family: 4 })) : []),
    ...(v6.status === "fulfilled" ? v6.value.map((address) => ({ address, family: 6 })) : [])
  ];
  if (!addresses.length) throw new McpDnsUnavailableError(`Could not resolve ${hostname}`);
  return addresses;
};

// The resolver an outbound call from the managed MCP gateway passes to openSafeHttpsStream.
export const mcpDnsResolverFor =
  (rootOrgId: string) =>
  async (hostname: string): Promise<LookupAddress[]> => {
    const admission = await lookups.tryRun(rootOrgId, () => resolveBoth(hostname));
    if (!admission.admitted) throw new McpDnsUnavailableError("Too many DNS lookups are in flight for this org");
    return admission.value;
  };
