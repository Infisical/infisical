import { TKubernetesProxyResolver } from "@app/domains/platform/resource-auth/ce/module";

import { TKubernetesGatewayReview } from "../services/dependencies";

const refuseToDial: TKubernetesProxyResolver = async () => {
  throw new Error("FakeKubernetesGatewayReview does not dial");
};

// Records proxy cycle checks. Set `proxyCycleRefusal` to make the check throw it, `dependents` for the delete guard,
// and `resolver` for the proxy resolver it hands out (refuses to dial by default).
export class FakeKubernetesGatewayReview implements TKubernetesGatewayReview {
  readonly proxyCycleChecks: Parameters<TKubernetesGatewayReview["assertNoProxyCycle"]>[0][] = [];

  proxyCycleRefusal: Error | null = null;

  readonly dependents = new Map<string, string[]>();

  resolver: TKubernetesProxyResolver = refuseToDial;

  buildProxyResolver(): TKubernetesProxyResolver {
    return this.resolver;
  }

  async assertNoProxyCycle(input: Parameters<TKubernetesGatewayReview["assertNoProxyCycle"]>[0]): Promise<void> {
    this.proxyCycleChecks.push(input);
    if (this.proxyCycleRefusal) throw this.proxyCycleRefusal;
  }

  async listReviewDependentNames(gatewayId: string): Promise<string[]> {
    return this.dependents.get(gatewayId) ?? [];
  }
}
