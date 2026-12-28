import { RuleViolationError } from "@app/domains/lib/errors";

type TGatewayTarget = { gatewayId?: string | null; gatewayPoolId?: string | null };

/** Direct, one gateway, or a pool. Never both a gateway and a pool. */
export class GatewayRoute {
  private constructor(
    readonly gatewayId: string | null,
    readonly gatewayPoolId: string | null
  ) {}

  static of(target: TGatewayTarget) {
    GatewayRoute.assertSingleTarget(target);
    return GatewayRoute.restore(target);
  }

  // No database constraint keeps a stored row to one target, so reading one never throws.
  static restore({ gatewayId, gatewayPoolId }: TGatewayTarget) {
    return new GatewayRoute(gatewayId ?? null, gatewayPoolId ?? null);
  }

  /** `undefined` leaves a target alone, `null` clears it. */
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

  /** The route after a request: naming one target clears the other, and a target it leaves out stays. */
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
