import { randomUUID } from "node:crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  ResourceAuthMethodType,
  ResourceType,
  TKubernetesRequestExecutor
} from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";

import { FakeGatewayConnectionService } from "../../../ce/testing/fake-gateway-connection-service";
import { FakeGatewayRoutingService } from "../../../ce/testing/fake-gateway-routing-service";
import { Gateway } from "../../models/gateway";
import { GatewayPool } from "../../models/gateway-pool";
import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { TKubernetesTunnelClient } from "../helpers/gateway-network-types";
import { KubernetesGatewayReviewService } from "./service";

class RecordingTunnelClient implements TKubernetesTunnelClient {
  readonly built: { connectionDetails: TGatewayV2ConnectionDetails; kubernetesHost?: string }[] = [];

  // eslint-disable-next-line class-methods-use-this
  resolveTarget(kubernetesHost?: string) {
    return kubernetesHost
      ? { targetHost: kubernetesHost, targetPort: 6443 }
      : { targetHost: "https://kubernetes.default.svc.cluster.local", targetPort: 443 };
  }

  buildExecutor(input: { connectionDetails: TGatewayV2ConnectionDetails; kubernetesHost?: string }) {
    this.built.push(input);
    const executor: TKubernetesRequestExecutor = async <T>() => ({ status: 200, data: {} as T });
    return executor;
  }
}

const setup = () => {
  const memory = buildInMemoryGatewayStores();
  const resourceAuthMethodService = new FakeResourceAuthMethodService();
  const gatewayConnectionService = new FakeGatewayConnectionService();
  const gatewayRoutingService = new FakeGatewayRoutingService();
  const kubernetesTunnelClient = new RecordingTunnelClient();
  const kubernetesGatewayReviewService = new KubernetesGatewayReviewService(
    memory.gatewayStore,
    memory.gatewayPoolStore,
    resourceAuthMethodService,
    gatewayConnectionService,
    gatewayRoutingService,
    kubernetesTunnelClient
  );

  const addGateway = async (orgId: string, name = `gw-${randomUUID()}`) => {
    const gateway = Gateway.create({ orgId, name });
    await memory.gatewayStore.insert(gateway);
    return gateway.id;
  };
  const addPool = async (orgId: string, memberIds: string[] = []) => {
    const pool = GatewayPool.create({ orgId, name: `pool-${randomUUID()}` });
    await memory.gatewayPoolStore.insert(pool);
    await Promise.all(memberIds.map((gatewayId) => memory.gatewayPoolStore.addMember({ poolId: pool.id, gatewayId })));
    return pool.id;
  };
  // Makes `gatewayId` review Kubernetes tokens through the given proxy.
  const reviewThrough = (gatewayId: string, proxy: { gatewayV2Id?: string; gatewayPoolId?: string }) =>
    resourceAuthMethodService.seed({
      resource: { type: ResourceType.Gateway, id: gatewayId },
      authMethod: {
        method: ResourceAuthMethodType.Kubernetes,
        config: {
          allowedNamespaces: "",
          allowedNames: "",
          allowedAudience: "",
          verifyTlsCertificate: true,
          ...proxy
        }
      }
    });

  return {
    ...memory,
    resourceAuthMethodService,
    gatewayConnectionService,
    gatewayRoutingService,
    kubernetesTunnelClient,
    kubernetesGatewayReviewService,
    addGateway,
    addPool,
    reviewThrough
  };
};

const resolverInput = { verifyTlsCertificate: true };

describe("KubernetesGatewayReviewService.buildProxyResolver", () => {
  test("should tunnel to the API server through the selected gateway", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, gatewayConnectionService } = setup();
    const orgId = randomUUID();
    const gatewayId = await addGateway(orgId);
    const resolve = kubernetesGatewayReviewService.buildProxyResolver();

    // Action
    const resolved = await resolve({
      ...resolverInput,
      orgId,
      gatewayV2Id: gatewayId,
      gatewayPoolId: null,
      kubernetesHost: "k8s.internal"
    });

    // Assert
    expect(resolved.target).toBe("k8s.internal");
    expect(gatewayConnectionService.platformRequests).toEqual([
      { gatewayId, targetHost: "k8s.internal", targetPort: 6443 }
    ]);
  });

  test("should name the gateway's own API server in gateway review mode", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway } = setup();
    const orgId = randomUUID();
    const gatewayId = await addGateway(orgId);

    // Action
    const resolved = await kubernetesGatewayReviewService.buildProxyResolver()({
      ...resolverInput,
      orgId,
      gatewayV2Id: gatewayId,
      gatewayPoolId: null
    });

    // Assert
    expect(resolved.target).toBe("the Kubernetes API server via the selected gateway");
  });

  test("should route a pool through the member routing selects", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, addPool, gatewayRoutingService, gatewayConnectionService } =
      setup();
    const orgId = randomUUID();
    const memberId = await addGateway(orgId);
    const poolId = await addPool(orgId, [memberId]);
    gatewayRoutingService.setPool(poolId, [{ id: memberId }]);

    // Action
    await kubernetesGatewayReviewService.buildProxyResolver()({
      ...resolverInput,
      orgId,
      gatewayV2Id: null,
      gatewayPoolId: poolId
    });

    // Assert
    expect(gatewayConnectionService.platformRequests.map((request) => request.gatewayId)).toEqual([memberId]);
  });

  test("should refuse another org's gateway as not found", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, gatewayConnectionService } = setup();
    const gatewayId = await addGateway(randomUUID());

    // Action
    const result = kubernetesGatewayReviewService.buildProxyResolver()({
      ...resolverInput,
      orgId: randomUUID(),
      gatewayV2Id: gatewayId,
      gatewayPoolId: null
    });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway with ID '${gatewayId}' not found` })
    );
    expect(gatewayConnectionService.platformRequests).toHaveLength(0);
  });

  test("should refuse another org's pool as not found", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addPool } = setup();
    const poolId = await addPool(randomUUID());

    // Action
    const result = kubernetesGatewayReviewService.buildProxyResolver()({
      ...resolverInput,
      orgId: randomUUID(),
      gatewayV2Id: null,
      gatewayPoolId: poolId
    });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway pool with ID '${poolId}' not found` })
    );
  });

  test("should refuse a gateway that has no connection details", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, gatewayConnectionService } = setup();
    const orgId = randomUUID();
    const gatewayId = await addGateway(orgId);
    gatewayConnectionService.missing.add(gatewayId);

    // Action
    const result = kubernetesGatewayReviewService.buildProxyResolver()({
      ...resolverInput,
      orgId,
      gatewayV2Id: gatewayId,
      gatewayPoolId: null
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it."
      })
    );
  });
});

describe("KubernetesGatewayReviewService.assertNoProxyCycle", () => {
  test("should refuse a gateway reviewing through itself", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway } = setup();
    const gatewayId = await addGateway(randomUUID());

    // Action
    const result = kubernetesGatewayReviewService.assertNoProxyCycle({
      resourceGatewayId: gatewayId,
      proxy: { gatewayV2Id: gatewayId }
    });

    // Assert
    await expect(result).rejects.toThrow(
      "A gateway cannot review its own Kubernetes token. Select a different gateway, one that is already enrolled and connected."
    );
  });

  test("should refuse a pool the gateway belongs to", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, addPool } = setup();
    const orgId = randomUUID();
    const gatewayId = await addGateway(orgId);
    const poolId = await addPool(orgId, [gatewayId]);

    // Action
    const result = kubernetesGatewayReviewService.assertNoProxyCycle({
      resourceGatewayId: gatewayId,
      proxy: { gatewayPoolId: poolId }
    });

    // Assert
    await expect(result).rejects.toThrow(
      "This gateway is a member of the selected pool, so the pool could be asked to review its own token. Choose a pool it does not belong to."
    );
  });

  test("should refuse a reviewer that reviews back through the gateway, through a pool member", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, addPool, reviewThrough } = setup();
    const orgId = randomUUID();
    const [a, b, c] = [await addGateway(orgId), await addGateway(orgId), await addGateway(orgId)];
    const poolId = await addPool(orgId, [c]);
    await reviewThrough(b, { gatewayPoolId: poolId });
    await reviewThrough(c, { gatewayV2Id: a });

    // Action
    const result = kubernetesGatewayReviewService.assertNoProxyCycle({
      resourceGatewayId: a,
      proxy: { gatewayV2Id: b }
    });

    // Assert
    await expect(result).rejects.toThrow(
      "The selected reviewer eventually reviews through this gateway, so neither could ever authenticate. Point one of them at a gateway outside the chain."
    );
  });

  test("should accept a chain that ends without coming back", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, reviewThrough } = setup();
    const orgId = randomUUID();
    const [a, b, c] = [await addGateway(orgId), await addGateway(orgId), await addGateway(orgId)];
    await reviewThrough(b, { gatewayV2Id: c });

    // Action
    const result = kubernetesGatewayReviewService.assertNoProxyCycle({
      resourceGatewayId: a,
      proxy: { gatewayV2Id: b }
    });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should stop walking after ten hops", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, reviewThrough } = setup();
    const orgId = randomUUID();
    const target = await addGateway(orgId);
    const chain = await Promise.all(Array.from({ length: 11 }, () => addGateway(orgId)));
    await Promise.all(chain.slice(0, -1).map((id, index) => reviewThrough(id, { gatewayV2Id: chain[index + 1] })));
    await reviewThrough(chain[10], { gatewayV2Id: target });

    // Action
    const result = kubernetesGatewayReviewService.assertNoProxyCycle({
      resourceGatewayId: target,
      proxy: { gatewayV2Id: chain[0] }
    });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});

describe("KubernetesGatewayReviewService.listReviewDependentNames", () => {
  test("should name the gateways that review through this one", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, reviewThrough } = setup();
    const orgId = randomUUID();
    const reviewer = await addGateway(orgId, "reviewer");
    const dependent = await addGateway(orgId, "dependent");
    await reviewThrough(dependent, { gatewayV2Id: reviewer });

    // Action
    const names = await kubernetesGatewayReviewService.listReviewDependentNames(reviewer);

    // Assert
    expect(names).toEqual(["dependent"]);
  });

  test("should skip reviewers that are not gateways or no longer exist", async () => {
    // Setup
    const { kubernetesGatewayReviewService, addGateway, resourceAuthMethodService } = setup();
    const reviewer = await addGateway(randomUUID());
    const kubernetes = {
      method: ResourceAuthMethodType.Kubernetes as const,
      config: { allowedNamespaces: "", allowedNames: "", allowedAudience: "", verifyTlsCertificate: true }
    };
    await resourceAuthMethodService.seed({
      resource: { type: ResourceType.Relay, id: randomUUID() },
      authMethod: { ...kubernetes, config: { ...kubernetes.config, gatewayV2Id: reviewer } }
    });
    await resourceAuthMethodService.seed({
      resource: { type: ResourceType.Gateway, id: randomUUID() },
      authMethod: { ...kubernetes, config: { ...kubernetes.config, gatewayV2Id: reviewer } }
    });

    // Action
    const names = await kubernetesGatewayReviewService.listReviewDependentNames(reviewer);

    // Assert
    expect(names).toEqual([]);
  });
});
