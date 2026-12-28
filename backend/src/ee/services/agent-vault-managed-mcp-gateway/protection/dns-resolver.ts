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

const afterMs = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const resolveBoth = async (hostname: string): Promise<LookupAddress[]> => {
  // c-ares reads no /etc/hosts, which is how internal names resolve where internal addresses are allowed.
  if (getConfig().ALLOW_INTERNAL_IP_CONNECTIONS) return dns.lookup(hostname, { all: true });
  const v4 = resolver.resolve4(hostname);
  const v6 = resolver.resolve6(hostname);
  // Some resolvers never answer AAAA. Once there is an IPv4 address the IPv6 answer gets a short grace, not the whole
  // timeout, and a late one is simply not used; with no IPv4 address it is waited for in full.
  const v6InTime = Promise.race([
    v6,
    v4.then(
      () => afterMs(MCP_LIMITS.dnsIpv6GraceMs).then((): string[] => []),
      () => v6
    )
  ]);
  const [a, aaaa] = await Promise.allSettled([v4, v6InTime]);
  const addresses: LookupAddress[] = [
    ...(a.status === "fulfilled" ? a.value.map((address) => ({ address, family: 4 })) : []),
    ...(aaaa.status === "fulfilled" ? aaaa.value.map((address) => ({ address, family: 6 })) : [])
  ];
  if (!addresses.length) throw new McpDnsUnavailableError(`Could not resolve ${hostname}`);
  return addresses;
};

// The resolver an outbound call from the managed MCP gateway passes to openSafeHttpsStream. An org's lookups at once on
// a pod are capped at its share of the pod's call slots, so one org's slow names can't queue every other org's; an
// instance with one org gets them all.
export const mcpDnsResolverFactory = ({ enforce }: { enforce: boolean }) => {
  const lookups = createKeyedConcurrencyLimiter({
    globalLimit: 256,
    perKeyLimit: enforce ? MCP_LIMITS.orgPodCallSlots : MCP_LIMITS.podCallSlots,
    maxWaitMs: MCP_LIMITS.dnsWaitMs,
    maxQueueDepth: 256,
    maxTrackedKeys: 10_000,
    maxTotalInFlight: 1_024
  });
  return {
    resolverFor:
      (rootOrgId: string) =>
      async (hostname: string): Promise<LookupAddress[]> => {
        const admission = await lookups.tryRun(rootOrgId, () => resolveBoth(hostname));
        if (!admission.admitted) throw new McpDnsUnavailableError("Too many DNS lookups are in flight for this org");
        return admission.value;
      }
  };
};

export type TMcpDnsResolver = ReturnType<typeof mcpDnsResolverFactory>;
