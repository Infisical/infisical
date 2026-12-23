import { randomUUID } from "node:crypto";

import { TKeyStoreFactory } from "@app/keystore/keystore";
import { createKeyedConcurrencyLimiter } from "@app/lib/concurrency/concurrency-limiter";
import { createThrottledRedisErrorLogger } from "@app/lib/config/redis";

import { MCP_LIMITS } from "./limits";

type TSlotKeyStore = Pick<TKeyStoreFactory, "claimSortedSetSlot" | "releaseSortedSetSlot">;

export const mcpSlotKeys = {
  org: (rootOrgId: string) => `agent-vault-mcp-calls:org:${rootOrgId}`,
  signIn: (sessionId: string) => `agent-vault-mcp-calls:sign-in:${sessionId}`,
  signInListing: (sessionId: string) => `agent-vault-mcp-listings:sign-in:${sessionId}`
};

export type TClaimedSlots = { release: () => void };

// Slots across pods, in sorted sets scored by expiry, renewed while the call runs with one command per key so it works
// on Redis Cluster. A slot a crashed pod left behind frees itself within the expiry. The org's slots keep tenants on
// shared pods from crowding each other, so an instance without the rate limiter (anything but Infisical Cloud) claims
// none; a sign-in's own cap holds everywhere.
export const mcpCallSlotsFactory = (keyStore: TSlotKeyStore, { enforce }: { enforce: boolean }) => {
  // Every upstream request on this pod takes one: a tool call, and each server a tools/list asks. Where tenants share
  // pods, one org gets only a share of them, so its slow server can't leave every other org on the pod busy.
  const podSlots = createKeyedConcurrencyLimiter({
    globalLimit: MCP_LIMITS.podCallSlots,
    perKeyLimit: enforce ? MCP_LIMITS.orgPodCallSlots : MCP_LIMITS.podCallSlots,
    maxWaitMs: MCP_LIMITS.podCallSlotWaitMs,
    maxQueueDepth: 256,
    maxTrackedKeys: 10_000,
    maxTotalInFlight: 1_024
  });

  // Null when no slot freed up in time, which the caller answers as busy.
  const runInPodSlot = async <T>(rootOrgId: string, work: () => Promise<T>): Promise<{ value: T } | null> => {
    const admission = await podSlots.tryRun(rootOrgId, work);
    return admission.admitted ? { value: admission.value } : null;
  };

  // Database queries on this pod, apart from the upstream slots: each holds a database connection and up to
  // dbSocketBudgetBytes of its reply for as long as the query runs.
  const dbSlots = createKeyedConcurrencyLimiter({
    globalLimit: MCP_LIMITS.dbPodCallSlots,
    perKeyLimit: enforce ? MCP_LIMITS.dbOrgPodCallSlots : MCP_LIMITS.dbPodCallSlots,
    maxWaitMs: MCP_LIMITS.podCallSlotWaitMs,
    maxQueueDepth: 256,
    maxTrackedKeys: 10_000,
    maxTotalInFlight: 1_024
  });
  // Null when no slot freed up in time, which the caller answers as busy.
  const runInDbSlot = async <T>(rootOrgId: string, work: () => Promise<T>): Promise<{ value: T } | null> => {
    const admission = await dbSlots.tryRun(rootOrgId, work);
    return admission.admitted ? { value: admission.value } : null;
  };

  // The services one sign-in's listings ask at once on this pod. A listing waits here for as long as it may run, so more
  // listings at once from one app finish later rather than come back without tools.
  const listingShare = createKeyedConcurrencyLimiter({
    globalLimit: 1_024,
    perKeyLimit: MCP_LIMITS.signInListingUpstreamSlots,
    maxWaitMs: MCP_LIMITS.listOverallMs,
    maxQueueDepth: 256,
    maxTrackedKeys: 10_000,
    maxTotalInFlight: 2_048
  });
  // Null when the sign-in's other listings held every slot for the whole wait.
  const runInListingShare = async <T>(sessionId: string, work: () => Promise<T>): Promise<{ value: T } | null> => {
    const admission = await listingShare.tryRun(sessionId, work);
    return admission.admitted ? { value: admission.value } : null;
  };

  const redisErrorLogger = createThrottledRedisErrorLogger(
    "agent-vault-mcp-call-slots",
    "Managed MCP gateway call slot claim failed, answering busy"
  );
  const claim = async (slots: { key: string; limit: number }[]): Promise<TClaimedSlots | "full"> => {
    const member = randomUUID();
    const claimed: string[] = [];
    const releaseAll = () => {
      claimed.forEach((key) => {
        void keyStore.releaseSortedSetSlot(key, member).catch(() => undefined);
      });
    };
    try {
      for (const slot of slots) {
        // eslint-disable-next-line no-await-in-loop
        const ok = await keyStore.claimSortedSetSlot(slot.key, member, slot.limit, MCP_LIMITS.callSlotExpirySeconds);
        if (!ok) {
          releaseAll();
          return "full";
        }
        claimed.push(slot.key);
      }
    } catch (error) {
      redisErrorLogger.log(error instanceof Error ? error : new Error(String(error)));
      releaseAll();
      return "full";
    }

    const renew = setInterval(() => {
      slots.forEach((slot) => {
        void keyStore
          .claimSortedSetSlot(slot.key, member, slot.limit, MCP_LIMITS.callSlotExpirySeconds)
          .catch(() => undefined);
      });
    }, MCP_LIMITS.callSlotRenewMs);
    renew.unref();

    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        clearInterval(renew);
        releaseAll();
      }
    };
  };

  const unclaimed: TClaimedSlots = { release: () => undefined };
  const claimOrg = async (rootOrgId: string) =>
    enforce ? claim([{ key: mcpSlotKeys.org(rootOrgId), limit: MCP_LIMITS.orgCallSlots }]) : unclaimed;

  return {
    runInPodSlot,
    runInDbSlot,
    // The org first, so a sign-in at its own cap never holds one of the org's slots.
    claimToolCall: async (rootOrgId: string, sessionId: string) => {
      const org = await claimOrg(rootOrgId);
      if (org === "full") return "org-full" as const;
      const signIn = await claim([{ key: mcpSlotKeys.signIn(sessionId), limit: MCP_LIMITS.signInCallSlots }]);
      if (signIn === "full") {
        org.release();
        return "sign-in-full" as const;
      }
      return {
        release: () => {
          signIn.release();
          org.release();
        }
      };
    },
    runInListingShare,
    claimListing: async (rootOrgId: string, sessionId: string) => {
      const org = await claimOrg(rootOrgId);
      if (org === "full") return "org-full" as const;
      const signIn = await claim([{ key: mcpSlotKeys.signInListing(sessionId), limit: MCP_LIMITS.signInListingSlots }]);
      if (signIn === "full") {
        org.release();
        return "sign-in-full" as const;
      }
      return {
        release: () => {
          signIn.release();
          org.release();
        }
      };
    }
  };
};

export type TMcpCallSlots = ReturnType<typeof mcpCallSlotsFactory>;
