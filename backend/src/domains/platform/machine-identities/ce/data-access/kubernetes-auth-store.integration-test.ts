import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { describeAuthMethodStoreContract } from "../testing/auth-method-store-contract";
import { kubernetesAuthFactory } from "../testing/federated-auth-method-factories";
import { insertAuthTemplate } from "../testing/insert-auth-template";
import { describeTemplateLinkedConfigStoreContract } from "../testing/template-linked-config-store-contract";
import { kubernetesTemplateLinkedFactory } from "../testing/template-linked-factories";
import { IdentityStore } from "./identity-store";
import { KubernetesAuthStore } from "./kubernetes-auth-store";
import { KubernetesGatewayUsageStore } from "./kubernetes-gateway-usage-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

describe("Kubernetes Auth store", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const newIdentity = async (orgId?: string) => {
    const identity = Identity.create({
      name: `identity-${randomId()}`,
      orgId: orgId ?? (await h.factories.organization()).id
    });
    await new IdentityStore(connection()).insert(identity);
    return identity;
  };

  describeAuthMethodStoreContract(
    "KubernetesAuthStore contract: postgres",
    async () => ({ store: new KubernetesAuthStore(connection()), newIdentityId: async () => (await newIdentity()).id }),
    kubernetesAuthFactory
  );

  describeTemplateLinkedConfigStoreContract(
    "KubernetesAuthStore template link contract: postgres",
    async () => ({
      store: new KubernetesAuthStore(connection()),
      newIdentityId: async () => (await newIdentity()).id,
      newTemplateId: () => insertAuthTemplate(h, "kubernetes")
    }),
    kubernetesTemplateLinkedFactory
  );

  describe("KubernetesGatewayUsageStore", () => {
    // A gateway and a pool in a new org, with one config sending through each and one sending straight.
    const seed = async () => {
      const org = await h.factories.organization();
      const [gateway] = (await h
        .db(TableName.GatewayV2)
        .insert({ orgId: org.id, name: `gw-${randomId()}` })
        .returning("id")) as { id: string }[];
      const [pool] = (await h
        .db(TableName.GatewayPool)
        .insert({ orgId: org.id, name: `pool-${randomId()}` })
        .returning("id")) as { id: string }[];
      const store = new KubernetesAuthStore(connection());
      const attach = async (columns: { gatewayV2Id?: string; gatewayPoolId?: string }) => {
        const identity = await newIdentity(org.id);
        const config = kubernetesAuthFactory.create(identity.id, POLICY);
        config.update(columns, POLICY);
        await store.insert(config);
        return { id: config.id, identityId: identity.id, identityName: identity.name };
      };
      const throughGateway = await attach({ gatewayV2Id: gateway.id });
      const throughPool = await attach({ gatewayPoolId: pool.id });
      await attach({});
      return { gatewayId: gateway.id, poolId: pool.id, throughGateway, throughPool };
    };

    test("should list the configs that send through a gateway with their identity's name", async () => {
      // Setup
      const { gatewayId, throughGateway } = await seed();

      // Action
      const found = await new KubernetesGatewayUsageStore(connection()).findByGatewayId(gatewayId);

      // Assert
      expect(found).toEqual([throughGateway]);
    });

    test("should list the configs that send through a pool", async () => {
      // Setup
      const { poolId, throughPool } = await seed();

      // Action
      const found = await new KubernetesGatewayUsageStore(connection()).findByGatewayPoolId(poolId);

      // Assert
      expect(found).toEqual([throughPool]);
    });

    test("should count per gateway and pool, with a zero for an unused one", async () => {
      // Setup
      const { gatewayId, poolId } = await seed();
      const unused = "00000000-0000-4000-8000-000000000000";
      const usageStore = new KubernetesGatewayUsageStore(connection());

      // Action
      const byGateway = await usageStore.countByGatewayIds([gatewayId, unused]);
      const byPool = await usageStore.countByGatewayPoolIds([poolId, unused]);
      const none = await usageStore.countByGatewayIds([]);

      // Assert
      expect(byGateway).toEqual(
        new Map([
          [gatewayId, 1],
          [unused, 0]
        ])
      );
      expect(byPool).toEqual(
        new Map([
          [poolId, 1],
          [unused, 0]
        ])
      );
      expect(none).toEqual(new Map());
    });
  });
});
