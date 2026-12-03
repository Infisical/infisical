import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { GcpAuthType, KubernetesTokenReviewMode, ResourceAuthMethodType } from "../../ce/models/auth-method";
import { ResourceType } from "../../ce/models/resource-ref";
import { AwsAuthConfig } from "../models/aws-auth-config";
import { GcpAuthConfig } from "../models/gcp-auth-config";
import { KubernetesAuthConfig } from "../models/kubernetes-auth-config";
import { ResourceAuthBinding } from "../models/resource-auth-binding";
import {
  describeResourceAuthBindingStoreContract,
  TResourceAuthBindingStoreFixture
} from "../testing/resource-auth-binding-store-contract";
import { ResourceAuthBindingStore } from "./resource-auth-binding-store";

describe("ResourceAuthBindingStore", () => {
  const h = setupIntegration();

  const newGateway = async () => {
    const org = await h.factories.organization();
    const [row] = await h
      .db(TableName.GatewayV2)
      .insert({ orgId: org.id, name: `gw-${randomId()}` })
      .returning("id");
    return row.id as string;
  };

  const postgresFixture = async (): Promise<TResourceAuthBindingStoreFixture> => ({
    resourceAuthBindingStore: new ResourceAuthBindingStore(poolStoreConnection(h.db, () => h.db)),
    resourceTypes: Object.values(ResourceType),
    newGateway,
    newGatewayPool: async () => {
      const org = await h.factories.organization();
      const [row] = await h
        .db(TableName.GatewayPool)
        .insert({ orgId: org.id, name: `pool-${randomId()}` })
        .returning("id");
      return row.id as string;
    },
    newResource: async (type) => {
      if (type === ResourceType.Gateway) return { type, id: await newGateway() };
      if (type === ResourceType.Relay) {
        const [row] = await h
          .db(TableName.Relay)
          .insert({ name: `relay-${randomId()}`, host: "relay.test" })
          .returning("id");
        return { type, id: row.id as string };
      }
      if (type === ResourceType.Kmip) {
        const org = await h.factories.organization();
        const [row] = await h
          .db(TableName.KmipServer)
          .insert({ orgId: org.id, name: `kmip-${randomId()}` })
          .returning("id");
        return { type, id: row.id as string };
      }
      const { project } = await h.newTenant();
      const [row] = await h
        .db(TableName.AgentVaultProxy)
        .insert({ projectId: project.id, name: `proxy-${randomId()}` })
        .returning("id");
      return { type, id: row.id as string };
    }
  });

  describeResourceAuthBindingStoreContract("postgres", postgresFixture);

  describe("ResourceAuthBindingStore.save", () => {
    const configRowCounts = async (authMethodId: string) => {
      const count = async (table: TableName) =>
        Number((await h.db(table).where({ authMethodId }).count("* as count").first())?.count ?? 0);
      return {
        aws: await count(TableName.ResourceAwsAuth),
        gcp: await count(TableName.ResourceGcpAuth),
        kubernetes: await count(TableName.ResourceKubernetesAuth)
      };
    };

    test("should keep only the current method's config row as the method changes", async () => {
      // Setup
      const { resourceAuthBindingStore, newResource } = await postgresFixture();
      const resource = await newResource(ResourceType.Gateway);
      const binding = ResourceAuthBinding.create({
        resource,
        method: ResourceAuthMethodType.Aws,
        config: AwsAuthConfig.create({ allowedAccountIds: "123456789012", allowedPrincipalArns: "" })
      });
      await resourceAuthBindingStore.insert(binding);
      const asAws = await configRowCounts(binding.id);

      // Action
      binding.changeMethod(
        ResourceAuthMethodType.Gcp,
        GcpAuthConfig.create({
          type: GcpAuthType.Iam,
          allowedServiceAccounts: "sa@p.iam.gserviceaccount.com",
          allowedProjects: "",
          allowedZones: ""
        })
      );
      await resourceAuthBindingStore.save(binding);
      const asGcp = await configRowCounts(binding.id);
      binding.changeMethod(
        ResourceAuthMethodType.Kubernetes,
        KubernetesAuthConfig.create({
          kubernetesHost: "https://cluster.example.com",
          tokenReviewMode: KubernetesTokenReviewMode.Api,
          gatewayV2Id: null,
          gatewayPoolId: null,
          allowedNamespaces: "infra",
          allowedNames: "",
          allowedAudience: "",
          verifyTlsCertificate: true,
          encryptedKubernetesCaCertificate: null,
          encryptedKubernetesTokenReviewerJwt: null
        })
      );
      await resourceAuthBindingStore.save(binding);
      const asKubernetes = await configRowCounts(binding.id);
      binding.changeMethod(ResourceAuthMethodType.Token, null);
      await resourceAuthBindingStore.save(binding);
      const asToken = await configRowCounts(binding.id);

      // Assert
      expect(asAws).toEqual({ aws: 1, gcp: 0, kubernetes: 0 });
      expect(asGcp).toEqual({ aws: 0, gcp: 1, kubernetes: 0 });
      expect(asKubernetes).toEqual({ aws: 0, gcp: 0, kubernetes: 1 });
      expect(asToken).toEqual({ aws: 0, gcp: 0, kubernetes: 0 });
    });
  });
});
