import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { KubernetesTokenReviewMode, TKubernetesProxyResolver } from "@app/domains/platform/resource-auth/ce/module";

import { TGatewayAttachService } from "../services/dependencies";

type TAttachMethod = Exclude<keyof TGatewayAttachService, "buildKubernetesProxyResolver">;

// For tests of code that attaches a gateway or pool. Seed the org of each gateway and pool in `gateways` and `pools`;
// an unknown or off-org id gets the real NotFound messages. Permissions are not modelled: set `refusals` to make a
// method throw before it does anything. Every call is recorded in `calls`.
export class FakeGatewayAttachService implements TGatewayAttachService {
  // gatewayId -> orgId
  readonly gateways = new Map<string, string>();

  // poolId -> orgId
  readonly pools = new Map<string, string>();

  // Orgs whose plan lacks gateway pools.
  readonly orgsWithoutPoolPlan = new Set<string>();

  // Orgs that require resources to connect through a pool.
  readonly orgsRequiringPools = new Set<string>();

  readonly refusals = new Map<TAttachMethod, Error>();

  readonly calls: { method: TAttachMethod; input: unknown }[] = [];

  readonly resolverCalls: Parameters<TKubernetesProxyResolver>[0][] = [];

  async resolveAttachableGatewayFromPool(input: { poolId: string; orgId: string; actor: TActorContext }) {
    this.record("resolveAttachableGatewayFromPool", input);
    this.assertPoolPlan(input.orgId);
    if (this.pools.get(input.poolId) !== input.orgId) {
      throw new EntityNotFoundError({ message: `Gateway pool with ID ${input.poolId} not found` });
    }
  }

  async assertGatewayBindingInOrg(input: { gatewayId?: string | null; gatewayPoolId?: string | null; orgId: string }) {
    this.record("assertGatewayBindingInOrg", input);
    if (input.gatewayId && this.gateways.get(input.gatewayId) !== input.orgId) {
      throw new EntityNotFoundError({ message: `Gateway with ID '${input.gatewayId}' not found` });
    }
    if (input.gatewayPoolId && this.pools.get(input.gatewayPoolId) !== input.orgId) {
      throw new EntityNotFoundError({ message: `Gateway pool with ID '${input.gatewayPoolId}' not found` });
    }
  }

  async assertIndividualGatewayAllowed(input: {
    orgId: string;
    gatewayId?: string | null;
    previousGatewayId?: string | null;
    inheritedFrom?: string;
  }) {
    this.record("assertIndividualGatewayAllowed", input);
    this.assertIndividualGateway(input);
  }

  async assertKubernetesProxyAttachable(input: {
    actor: TActorContext;
    proxy: { gatewayV2Id?: string | null; gatewayPoolId?: string | null; tokenReviewMode?: string | null };
    previousGatewayV2Id?: string | null;
  }) {
    this.record("assertKubernetesProxyAttachable", input);
    const { actor, proxy, previousGatewayV2Id } = input;
    if (proxy.gatewayV2Id && proxy.tokenReviewMode !== KubernetesTokenReviewMode.Gateway) {
      this.assertIndividualGateway({
        orgId: actor.org.id,
        gatewayId: proxy.gatewayV2Id,
        previousGatewayId: previousGatewayV2Id
      });
    }
    if (proxy.gatewayPoolId) this.assertPoolPlan(actor.org.id);
  }

  // A resolver that records its inputs and answers every request with 200 and an empty body.
  buildKubernetesProxyResolver(): TKubernetesProxyResolver {
    return async (input) => {
      this.resolverCalls.push(input);
      return {
        executor: async () => ({ status: 200, data: {} }) as never,
        target: input.kubernetesHost || "the Kubernetes API server via the selected gateway"
      };
    };
  }

  private record(method: TAttachMethod, input: unknown) {
    this.calls.push({ method, input });
    const refusal = this.refusals.get(method);
    if (refusal) throw refusal;
  }

  private assertPoolPlan(orgId: string) {
    if (this.orgsWithoutPoolPlan.has(orgId)) {
      throw new RuleViolationError({
        message: "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan."
      });
    }
  }

  private assertIndividualGateway({
    orgId,
    gatewayId,
    previousGatewayId,
    inheritedFrom
  }: {
    orgId: string;
    gatewayId?: string | null;
    previousGatewayId?: string | null;
    inheritedFrom?: string;
  }) {
    if (!gatewayId || gatewayId === previousGatewayId || !this.orgsRequiringPools.has(orgId)) return;
    if (inheritedFrom) {
      throw new RuleViolationError({
        message: `${inheritedFrom} uses an individual gateway, but your organization requires resources to connect through a gateway pool. Update it to use a gateway pool, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking.`
      });
    }
    throw new RuleViolationError({
      message:
        "Your organization requires resources to connect through a gateway pool. Select a gateway pool instead of an individual gateway, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking."
    });
  }
}
