import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  ResourceType,
  TKubernetesProxyResolver,
  TResourceAuthMethodService
} from "@app/domains/platform/resource-auth/ce/module";

import { TGatewayConnectionService, TGatewayRoutingService } from "../../../ce/services/dependencies";
import { TGatewayPoolStore, TGatewayStore, TKubernetesGatewayReview } from "../dependencies";
import { TKubernetesTunnelClient } from "../helpers/gateway-network-types";

// The cycle walk stops here, so a cycle already in the data cannot spin it.
const MAX_PROXY_CHAIN_DEPTH = 10;

const UNREACHABLE_PROXY_MESSAGE =
  "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it.";

const GATEWAY_REVIEW_TARGET = "the Kubernetes API server via the selected gateway";

type TProxy = { gatewayV2Id?: string | null; gatewayPoolId?: string | null };

export class KubernetesGatewayReviewService implements TKubernetesGatewayReview {
  constructor(
    private readonly gatewayStore: TGatewayStore,
    private readonly gatewayPoolStore: TGatewayPoolStore,
    private readonly resourceAuthMethodService: Pick<
      TResourceAuthMethodService,
      "listKubernetesReviewers" | "findKubernetesProxyOf"
    >,
    private readonly gatewayConnectionService: TGatewayConnectionService,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "selectGatewayFromPool">,
    private readonly kubernetesTunnelClient: TKubernetesTunnelClient
  ) {}

  buildProxyResolver(): TKubernetesProxyResolver {
    return async ({ orgId, gatewayV2Id, gatewayPoolId, kubernetesHost, caCertificate, verifyTlsCertificate }) => {
      // Without this an editor could name another tenant's gateway or pool and have us mint proxy credentials for it,
      // sending requests into that tenant's network. Connection details look their argument up by id alone.
      if (gatewayV2Id) {
        const gateway = await this.gatewayStore.findById(gatewayV2Id);
        if (!gateway || gateway.orgId !== orgId) {
          throw new EntityNotFoundError({ message: `Gateway with ID '${gatewayV2Id}' not found` });
        }
      }
      if (gatewayPoolId) {
        const pool = await this.gatewayPoolStore.findById(gatewayPoolId);
        if (!pool || pool.orgId !== orgId) {
          throw new EntityNotFoundError({ message: `Gateway pool with ID '${gatewayPoolId}' not found` });
        }
      }

      // The target is baked into the client certificate, so the executor must dial the same one.
      const { targetHost, targetPort } = this.kubernetesTunnelClient.resolveTarget(kubernetesHost);
      const connectionDetails = await this.resolveConnectionDetails({
        gatewayV2Id,
        gatewayPoolId,
        targetHost,
        targetPort
      });
      if (!connectionDetails) {
        throw new RuleViolationError({ message: UNREACHABLE_PROXY_MESSAGE });
      }

      return {
        executor: this.kubernetesTunnelClient.buildExecutor({
          connectionDetails,
          kubernetesHost,
          caCertificate,
          verifyTlsCertificate
        }),
        target: kubernetesHost || GATEWAY_REVIEW_TARGET
      };
    };
  }

  // A gateway cannot vouch for itself: the proxy runs over its own tunnel, which only exists once it has authenticated.
  // Covers pools too, since selecting a healthy member can land on itself while a stale heartbeat is within its TTL.
  async assertNoProxyCycle({ resourceGatewayId, proxy }: { resourceGatewayId: string; proxy: TProxy }): Promise<void> {
    if (proxy.gatewayV2Id === resourceGatewayId) {
      throw new RuleViolationError({
        message:
          "A gateway cannot review its own Kubernetes token. Select a different gateway, one that is already enrolled and connected."
      });
    }

    if (proxy.gatewayPoolId) {
      const members = await this.gatewayPoolStore.listMembers(proxy.gatewayPoolId);
      if (members.some((member) => member.id === resourceGatewayId)) {
        throw new RuleViolationError({
          message:
            "This gateway is a member of the selected pool, so the pool could be asked to review its own token. Choose a pool it does not belong to."
        });
      }
    }

    await this.assertChainAvoids(resourceGatewayId, proxy, 0, new Set<string>());
  }

  async listReviewDependentNames(gatewayId: string): Promise<string[]> {
    const reviewers = await this.resourceAuthMethodService.listKubernetesReviewers({ gatewayId });
    const gateways = await Promise.all(
      reviewers
        .filter((reviewer) => reviewer.type === ResourceType.Gateway)
        .map((reviewer) => this.gatewayStore.findById(reviewer.id))
    );
    return gateways.flatMap((gateway) => (gateway ? [gateway.name] : []));
  }

  private async resolveConnectionDetails({
    gatewayV2Id,
    gatewayPoolId,
    targetHost,
    targetPort
  }: {
    gatewayV2Id: string | null;
    gatewayPoolId: string | null;
    targetHost: string;
    targetPort: number;
  }) {
    if (gatewayPoolId) {
      const selected = await this.gatewayRoutingService.selectGatewayFromPool({ poolId: gatewayPoolId });
      return this.gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId: selected.id,
        targetHost,
        targetPort
      });
    }
    if (!gatewayV2Id) return undefined;
    return this.gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId: gatewayV2Id,
      targetHost,
      targetPort
    });
  }

  // The gateways a proxy selection could route through: the one named, or every member of the pool.
  private async expandProxyToGateways(proxy: TProxy): Promise<string[]> {
    if (proxy.gatewayV2Id) return [proxy.gatewayV2Id];
    if (!proxy.gatewayPoolId) return [];
    const members = await this.gatewayPoolStore.listMembers(proxy.gatewayPoolId);
    return members.map((member) => member.id);
  }

  // Reviewing through a gateway that reviews back through this one leaves neither able to log in, since each waits on
  // a tunnel the other has not built yet. Recursive so a wide pool fans out in parallel.
  private async assertChainAvoids(gatewayId: string, proxy: TProxy, depth: number, seen: Set<string>): Promise<void> {
    if (depth >= MAX_PROXY_CHAIN_DEPTH) return;

    const candidates = await this.expandProxyToGateways(proxy);
    if (candidates.includes(gatewayId)) {
      throw new RuleViolationError({
        message:
          "The selected reviewer eventually reviews through this gateway, so neither could ever authenticate. Point one of them at a gateway outside the chain."
      });
    }

    await Promise.all(
      candidates
        .filter((candidate) => !seen.has(candidate))
        .map(async (candidate) => {
          seen.add(candidate);
          const stored = await this.resourceAuthMethodService.findKubernetesProxyOf({
            type: ResourceType.Gateway,
            id: candidate
          });
          await this.assertChainAvoids(gatewayId, stored ?? {}, depth + 1, seen);
        })
    );
  }
}
