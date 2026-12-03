import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { GatewayTransportError } from "@app/lib/errors";
import { TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";

import {
  TGatewayPoolMemberFilter,
  TGatewayRecord,
  TGatewayRoutingService,
  TRunWithPoolFailoverInput,
  TSelectGatewayFromPoolInput
} from "../services/dependencies";

// For tests of code that routes through a gateway pool. Set each pool's healthy members with setPool; selection picks
// the first eligible member, so tests are deterministic. Failover retries on the next member only for a
// GatewayTransportError, up to maxAttempts (default 2), like the real service.
export class FakeGatewayRoutingService implements TGatewayRoutingService {
  // poolId -> healthy members, in selection order.
  readonly pools = new Map<string, TGatewayRecord[]>();

  // Every gateway an operation ran on, in order.
  readonly attempts: string[] = [];

  readonly connectionRequests: { poolId: string; gatewayId: string; targetHost: string; targetPort: number }[] = [];

  connectionDetails: TGatewayV2ConnectionDetails | undefined = undefined;

  setPool(poolId: string, members: Partial<TGatewayRecord>[]) {
    this.pools.set(
      poolId,
      members.map(
        (member, index) => ({ id: `${poolId}-gateway-${index}`, name: `gateway-${index}`, ...member }) as TGatewayRecord
      )
    );
    return this;
  }

  async selectGatewayFromPool({
    poolId,
    exclude,
    filter,
    unavailableMessage
  }: TSelectGatewayFromPoolInput): Promise<TGatewayRecord> {
    const members = this.pools.get(poolId);
    if (!members) throw new EntityNotFoundError({ message: `Gateway pool with ID '${poolId}' not found` });
    const selected = members.find((member) => !exclude?.has(member.id) && (filter ? filter(member) : true));
    if (!selected) {
      throw new RuleViolationError({ message: unavailableMessage ?? "Gateway pool has no healthy gateways." });
    }
    return selected;
  }

  pickHealthyGateway(poolId: string): Promise<TGatewayRecord> {
    return this.selectGatewayFromPool({ poolId });
  }

  async listHealthyGateways(poolId: string): Promise<TGatewayRecord[]> {
    return [...(this.pools.get(poolId) ?? [])];
  }

  async runWithPoolFailover<T>(
    { poolId, gatewayId, filter, maxAttempts = 2, unavailableMessage }: TRunWithPoolFailoverInput,
    operation: (gatewayId: string) => Promise<T>
  ): Promise<{ result: T; gatewayId: string }> {
    if (gatewayId || !poolId) {
      if (!gatewayId) {
        throw new RuleViolationError({ message: unavailableMessage ?? "No gateway or gateway pool is configured." });
      }
      this.attempts.push(gatewayId);
      return { result: await operation(gatewayId), gatewayId };
    }

    const tried = new Set<string>();
    let lastError: unknown;
    /* eslint-disable no-await-in-loop */
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let selected: TGatewayRecord;
      try {
        selected = await this.selectGatewayFromPool({ poolId, exclude: tried, filter, unavailableMessage });
      } catch (err) {
        if (!lastError) throw err;
        break;
      }
      tried.add(selected.id);
      this.attempts.push(selected.id);
      try {
        return { result: await operation(selected.id), gatewayId: selected.id };
      } catch (err) {
        if (!(err instanceof GatewayTransportError)) throw err;
        lastError = err;
      }
    }
    /* eslint-enable no-await-in-loop */
    throw lastError instanceof Error
      ? lastError
      : new RuleViolationError({ message: "Failed to reach any gateway in the pool." });
  }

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
      return (await this.selectGatewayFromPool({ poolId: gatewayPoolId, filter, unavailableMessage })).id;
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
    const selected = await this.selectGatewayFromPool({ poolId });
    this.connectionRequests.push({ poolId, gatewayId: selected.id, targetHost, targetPort });
    return this.connectionDetails;
  }
}
