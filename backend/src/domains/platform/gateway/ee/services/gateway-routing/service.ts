import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { GatewayTransportError } from "@app/lib/errors";
import { runGatewayAttempt } from "@app/lib/gateway-v2/gateway-attempt-context";
import { canLoadBalance, pickRandomGateway, shuffleForTieBreak } from "@app/lib/gateway-v2/gateway-pool-selection-fns";
import { isAttemptRetryable } from "@app/lib/gateway-v2/gateway-retry";
import { TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";
import { logger } from "@app/lib/logger";

import {
  TGatewayConnectionService,
  TGatewayPoolMemberFilter,
  TGatewayRecord,
  TGatewayRoutingService,
  TRunWithPoolFailoverInput,
  TSelectGatewayFromPoolInput
} from "../../../ce/services/dependencies";
import { TGatewayPoolStore, TGetLoadTracker } from "../dependencies";

// One retry past the first attempt. Higher multiplies load onto whichever members are still up, which is the flood
// this is meant to avoid.
export const DEFAULT_POOL_FAILOVER_ATTEMPTS = 2;

const NO_HEALTHY_GATEWAYS_MESSAGE = "Gateway pool has no healthy gateways.";

export class GatewayRoutingService implements TGatewayRoutingService {
  constructor(
    private readonly gatewayPoolStore: Pick<TGatewayPoolStore, "findById" | "listHealthyMembers">,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId"
    >,
    private readonly getLoadTracker: TGetLoadTracker
  ) {}

  async selectGatewayFromPool({
    poolId,
    exclude,
    filter,
    unavailableMessage
  }: TSelectGatewayFromPoolInput): Promise<TGatewayRecord> {
    const targetPool = await this.gatewayPoolStore.findById(poolId);
    if (!targetPool) {
      throw new EntityNotFoundError({ message: `Gateway pool with ID '${poolId}' not found` });
    }

    const healthyGateways = await this.gatewayPoolStore.listHealthyMembers(poolId);

    const eligible = healthyGateways
      .filter((gateway) => !exclude?.has(gateway.id))
      .filter((gateway) => (filter ? filter(gateway) : true));

    if (eligible.length === 0) {
      throw new RuleViolationError({ message: unavailableMessage ?? NO_HEALTHY_GATEWAYS_MESSAGE });
    }

    const loadTracker = this.getLoadTracker();
    let selected: TGatewayRecord | undefined;
    let claimedAtomically = false;
    // Outlives the try so the fallback keeps the suspect filter.
    let pool = eligible;

    if (loadTracker) {
      try {
        const ids = eligible.map((gateway) => gateway.id);
        const suspect = await loadTracker.getSuspect(ids);
        // All-suspect is still worth attempting: refusing to route is a guaranteed outage.
        const candidates = eligible.filter((gateway) => !suspect.has(gateway.id));
        pool = candidates.length > 0 ? candidates : eligible;

        const scores = await loadTracker.getScores(pool.map((gateway) => gateway.id));

        if (canLoadBalance(pool, scores)) {
          // Two calls would let every concurrent selection read the same minimum and pile onto it.
          const claimed = await loadTracker.claimLeastLoaded(
            shuffleForTieBreak(pool, Math.random).map((gateway) => ({
              id: gateway.id,
              base: scores.get(gateway.id)?.base ?? 0
            }))
          );
          selected = pool.find((gateway) => gateway.id === claimed);
          if (selected) claimedAtomically = true;
        } else {
          // A member too old to report leaves nothing sound to compare or claim against.
          selected = pickRandomGateway(pool);
        }
      } catch (err) {
        logger.warn({ err, poolId }, `Gateway load lookup failed, falling back to random selection [poolId=${poolId}]`);
      }
    }

    if (!selected) selected = pickRandomGateway(pool);
    if (!selected) throw new RuleViolationError({ message: unavailableMessage ?? NO_HEALTHY_GATEWAYS_MESSAGE });

    // Bookkeeping must never fail a selection. The atomic path already claimed its member.
    if (!claimedAtomically) {
      try {
        await loadTracker?.reserve(selected.id);
      } catch (err) {
        logger.warn({ err, poolId }, `Failed to reserve gateway capacity [poolId=${poolId}]`);
      }
    }

    logger.info(
      { poolId, selectedGatewayId: selected.id },
      `Pool gateway selection: picked gateway [gatewayId=${selected.id}] from pool [poolId=${poolId}]`
    );
    return selected;
  }

  pickHealthyGateway(poolId: string): Promise<TGatewayRecord> {
    return this.selectGatewayFromPool({ poolId });
  }

  listHealthyGateways(poolId: string): Promise<TGatewayRecord[]> {
    return this.gatewayPoolStore.listHealthyMembers(poolId);
  }

  // Retries on another member only for a failed tunnel, the one case that cannot have reached the target.
  async runWithPoolFailover<T>(
    {
      poolId,
      gatewayId,
      filter,
      maxAttempts = DEFAULT_POOL_FAILOVER_ATTEMPTS,
      unavailableMessage
    }: TRunWithPoolFailoverInput,
    operation: (gatewayId: string) => Promise<T>
  ): Promise<{ result: T; gatewayId: string }> {
    if (gatewayId || !poolId) {
      if (!gatewayId) {
        throw new RuleViolationError({ message: unavailableMessage ?? "No gateway or gateway pool is configured." });
      }
      return { result: await operation(gatewayId), gatewayId };
    }

    const tried = new Set<string>();
    let lastError: unknown;

    // Sequential by design: each attempt has to know which member just failed.
    /* eslint-disable no-await-in-loop */
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let selected: TGatewayRecord;
      try {
        selected = await this.selectGatewayFromPool({ poolId, exclude: tried, filter, unavailableMessage });
      } catch (err) {
        // After the first attempt the transport failure is the useful error, not "no healthy gateways".
        if (!lastError) throw err;
        break;
      }
      tried.add(selected.id);

      const gatewayAttempt = { transportFailed: false, tunnelEstablished: false };
      try {
        return {
          result: await runGatewayAttempt(gatewayAttempt, () => operation(selected.id)),
          gatewayId: selected.id
        };
      } catch (err) {
        // Providers rewrap gateway errors in their own errors, so the async-local flag is the only reliable signal
        // that nothing reached the target.
        const retryable = isAttemptRetryable({
          transportFailed: gatewayAttempt.transportFailed,
          tunnelEstablished: gatewayAttempt.tunnelEstablished,
          isTransportError: err instanceof GatewayTransportError
        });
        if (!retryable) throw err;
        lastError = err;
        logger.warn(
          { err, poolId, gatewayId: selected.id, attempt },
          `Gateway unreachable, retrying on another pool member [poolId=${poolId}] [gatewayId=${selected.id}]`
        );
      }
    }
    /* eslint-enable no-await-in-loop */

    throw lastError instanceof Error
      ? lastError
      : new RuleViolationError({ message: "Failed to reach any gateway in the pool." });
  }

  // gatewayId as is, else a healthy pool member. Null when neither is set.
  async resolveEffectiveGatewayId({
    gatewayId,
    gatewayPoolId,
    filter,
    unavailableMessage
  }: {
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
    filter?: TGatewayPoolMemberFilter;
    unavailableMessage?: string;
  }): Promise<string | null> {
    if (gatewayId) return gatewayId;
    if (gatewayPoolId) {
      const picked = await this.selectGatewayFromPool({ poolId: gatewayPoolId, filter, unavailableMessage });
      return picked.id;
    }
    return null;
  }

  async getPlatformConnectionDetailsByPoolId({
    poolId,
    targetHost,
    targetPort
  }: {
    poolId: string;
    targetHost: string;
    targetPort: number;
  }): Promise<TGatewayV2ConnectionDetails | undefined> {
    const selectedGateway = await this.selectGatewayFromPool({ poolId });

    return this.gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId: selectedGateway.id,
      targetHost,
      targetPort
    });
  }
}
