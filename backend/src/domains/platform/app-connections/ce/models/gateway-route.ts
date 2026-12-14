import { RuleViolationError } from "@app/domains/lib/errors";

type TGatewayTarget = { gatewayId?: string | null; gatewayPoolId?: string | null };

/**
 * How a connection reaches its service: directly, through one gateway, or through a gateway pool. A connection
 * never has both a gateway and a pool.
 */
export class GatewayRoute {
  private constructor(
    readonly gatewayId: string | null,
    readonly gatewayPoolId: string | null
  ) {}

  static of({ gatewayId, gatewayPoolId }: TGatewayTarget) {
    return new GatewayRoute(gatewayId ?? null, gatewayPoolId ?? null);
  }

  /** A request names at most one target; `undefined` leaves a target as it is and `null` clears it. */
  static assertSingleTarget({ gatewayId, gatewayPoolId }: TGatewayTarget) {
    if (gatewayId && gatewayPoolId) {
      throw new RuleViolationError({ message: "Cannot specify both a gateway and a gateway pool" });
    }
  }

  get isDirect() {
    return !this.gatewayId && !this.gatewayPoolId;
  }

  differsFrom(other: TGatewayTarget) {
    return this.gatewayId !== (other.gatewayId ?? null) || this.gatewayPoolId !== (other.gatewayPoolId ?? null);
  }

  /** Setting a gateway clears the pool and setting a pool clears the gateway. */
  withRequested({ gatewayId, gatewayPoolId }: TGatewayTarget) {
    if (gatewayId !== undefined && gatewayPoolId !== undefined) return GatewayRoute.of({ gatewayId, gatewayPoolId });
    if (gatewayId !== undefined) {
      return GatewayRoute.of({ gatewayId, gatewayPoolId: gatewayId !== null ? null : this.gatewayPoolId });
    }
    if (gatewayPoolId !== undefined) {
      return GatewayRoute.of({ gatewayId: gatewayPoolId !== null ? null : this.gatewayId, gatewayPoolId });
    }
    return this;
  }
}
