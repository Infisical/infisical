import { randomUUID } from "node:crypto";

import { GcpAuthType, KubernetesTokenReviewMode, ResourceAuthMethodType } from "../../ce/models/auth-method";
import { ResourceType, TResourceRef } from "../../ce/models/resource-ref";
import { AwsAuthConfig } from "../models/aws-auth-config";
import { GcpAuthConfig } from "../models/gcp-auth-config";
import { KubernetesAuthConfig, TKubernetesAuthConfigRecord } from "../models/kubernetes-auth-config";
import { ResourceAuthBinding } from "../models/resource-auth-binding";
import { TResourceAuthBindingStore } from "../services/dependencies";
import { InMemoryResourceAuthBindingStore } from "./in-memory-resource-auth-binding-store";

// Foreign keys make each backend create its own resources, gateways and pools.
export type TResourceAuthBindingStoreFixture = {
  resourceAuthBindingStore: TResourceAuthBindingStore;
  resourceTypes: ResourceType[];
  newResource: (type: ResourceType) => Promise<TResourceRef>;
  newGateway: () => Promise<string>;
  newGatewayPool: () => Promise<string>;
};

export const inMemoryResourceAuthBindingStoreFixture = async (): Promise<TResourceAuthBindingStoreFixture> => ({
  resourceAuthBindingStore: new InMemoryResourceAuthBindingStore(),
  resourceTypes: Object.values(ResourceType),
  newResource: async (type) => ({ type, id: randomUUID() }),
  newGateway: async () => randomUUID(),
  newGatewayPool: async () => randomUUID()
});

const aws = () =>
  AwsAuthConfig.create({ allowedAccountIds: "123456789012", allowedPrincipalArns: "arn:aws:iam::1:role/*" });

const gcp = () =>
  GcpAuthConfig.create({
    type: GcpAuthType.Iam,
    allowedServiceAccounts: "sa@p.iam.gserviceaccount.com",
    allowedProjects: "my-project",
    allowedZones: ""
  });

const kubernetes = (overrides: Partial<TKubernetesAuthConfigRecord> = {}) =>
  KubernetesAuthConfig.create({
    kubernetesHost: "https://cluster.example.com",
    tokenReviewMode: KubernetesTokenReviewMode.Api,
    gatewayV2Id: null,
    gatewayPoolId: null,
    allowedNamespaces: "infra",
    allowedNames: "gateway",
    allowedAudience: "infisical",
    verifyTlsCertificate: true,
    encryptedKubernetesCaCertificate: Buffer.from("encrypted-ca"),
    encryptedKubernetesTokenReviewerJwt: Buffer.from("encrypted-jwt"),
    ...overrides
  });

export const describeResourceAuthBindingStoreContract = (
  name: string,
  setup: () => Promise<TResourceAuthBindingStoreFixture>
) => {
  describe(`ResourceAuthBindingStore contract: ${name}`, () => {
    test("should insert a binding of each resource type and find it by resource and by id", async () => {
      // Setup
      const { resourceAuthBindingStore, resourceTypes, newResource } = await setup();

      const bindings = await Promise.all(
        resourceTypes.map(async (type) => {
          const resource = await newResource(type);
          const binding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Token, config: null });
          await resourceAuthBindingStore.insert(binding);
          return binding;
        })
      );

      // Action
      const found = await Promise.all(
        bindings.map(async (binding) => ({
          byResource: await resourceAuthBindingStore.findByResource(binding.resource),
          byId: await resourceAuthBindingStore.findById(binding.id)
        }))
      );

      // Assert
      found.forEach(({ byResource, byId }, index) => {
        const binding = bindings[index];
        expect(byResource?.id).toBe(binding.id);
        expect(byResource?.resource).toEqual(binding.resource);
        expect(byResource?.method).toBe(ResourceAuthMethodType.Token);
        expect(byResource?.config).toBeNull();
        expect(byId?.resource).toEqual(binding.resource);
      });
    });

    test("should round trip the config of each method", async () => {
      // Setup
      const { resourceAuthBindingStore, newResource } = await setup();
      const awsBinding = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Gateway),
        method: ResourceAuthMethodType.Aws,
        config: aws()
      });
      const gcpBinding = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Gateway),
        method: ResourceAuthMethodType.Gcp,
        config: gcp()
      });
      const k8sBinding = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Gateway),
        method: ResourceAuthMethodType.Kubernetes,
        config: kubernetes()
      });
      await resourceAuthBindingStore.insert(awsBinding);
      await resourceAuthBindingStore.insert(gcpBinding);
      await resourceAuthBindingStore.insert(k8sBinding);

      // Action
      const foundAws = await resourceAuthBindingStore.findById(awsBinding.id);
      const foundGcp = await resourceAuthBindingStore.findById(gcpBinding.id);
      const foundK8s = await resourceAuthBindingStore.findById(k8sBinding.id);

      // Assert
      expect(foundAws?.awsConfig).toMatchObject({
        id: expect.any(String) as string,
        allowedAccountIds: "123456789012",
        allowedPrincipalArns: "arn:aws:iam::1:role/*"
      });
      expect(foundAws?.gcpConfig).toBeNull();
      expect(foundGcp?.gcpConfig).toMatchObject({
        type: GcpAuthType.Iam,
        allowedServiceAccounts: "sa@p.iam.gserviceaccount.com",
        allowedProjects: "my-project",
        allowedZones: ""
      });
      expect(foundK8s?.kubernetesConfig).toMatchObject({
        kubernetesHost: "https://cluster.example.com",
        tokenReviewMode: KubernetesTokenReviewMode.Api,
        gatewayV2Id: null,
        gatewayPoolId: null,
        allowedNamespaces: "infra",
        allowedNames: "gateway",
        allowedAudience: "infisical",
        verifyTlsCertificate: true
      });
      expect(foundK8s?.kubernetesConfig?.encryptedKubernetesCaCertificate?.toString()).toBe("encrypted-ca");
      expect(foundK8s?.kubernetesConfig?.encryptedKubernetesTokenReviewerJwt?.toString()).toBe("encrypted-jwt");
    });

    test("should find nothing for an unknown resource, an unknown id or an id that isn't a UUID", async () => {
      // Setup
      const { resourceAuthBindingStore, newResource } = await setup();
      const resource = await newResource(ResourceType.Gateway);
      await resourceAuthBindingStore.insert(
        ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Token, config: null })
      );

      // Action
      const unknown = await resourceAuthBindingStore.findByResource({ type: ResourceType.Gateway, id: randomUUID() });
      const otherType = await resourceAuthBindingStore.findByResource({ type: ResourceType.Relay, id: resource.id });
      const unknownId = await resourceAuthBindingStore.findById(randomUUID());
      const notUuid = await resourceAuthBindingStore.findById("not-a-uuid");
      const notUuidResource = await resourceAuthBindingStore.findByResource({ type: ResourceType.Gateway, id: "nope" });

      // Assert
      expect(unknown).toBeNull();
      expect(otherType).toBeNull();
      expect(unknownId).toBeNull();
      expect(notUuid).toBeNull();
      expect(notUuidResource).toBeNull();
    });

    test("should not bind the same resource twice", async () => {
      // Setup
      const { resourceAuthBindingStore, newResource } = await setup();
      const resource = await newResource(ResourceType.Relay);
      await resourceAuthBindingStore.insert(
        ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Token, config: null })
      );

      // Action
      const second = resourceAuthBindingStore.insert(
        ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Aws, config: aws() })
      );

      // Assert
      await expect(second).rejects.toThrow();
      expect((await resourceAuthBindingStore.findByResource(resource))?.method).toBe(ResourceAuthMethodType.Token);
    });

    test("should replace the method and drop the old config on save", async () => {
      // Setup
      const { resourceAuthBindingStore, newResource } = await setup();
      const resource = await newResource(ResourceType.Gateway);
      const binding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Aws, config: aws() });
      await resourceAuthBindingStore.insert(binding);

      // Action
      binding.changeMethod(ResourceAuthMethodType.Gcp, gcp());
      await resourceAuthBindingStore.save(binding);
      const asGcp = await resourceAuthBindingStore.findByResource(resource);
      binding.changeMethod(ResourceAuthMethodType.Token, null);
      await resourceAuthBindingStore.save(binding);
      const asToken = await resourceAuthBindingStore.findByResource(resource);
      binding.changeMethod(ResourceAuthMethodType.Aws, aws());
      await resourceAuthBindingStore.save(binding);
      const backToAws = await resourceAuthBindingStore.findByResource(resource);

      // Assert
      expect(asGcp?.id).toBe(binding.id);
      expect(asGcp?.method).toBe(ResourceAuthMethodType.Gcp);
      expect(asGcp?.awsConfig).toBeNull();
      expect(asGcp?.gcpConfig?.allowedProjects).toBe("my-project");
      expect(asToken?.method).toBe(ResourceAuthMethodType.Token);
      expect(asToken?.config).toBeNull();
      expect(backToAws?.awsConfig?.allowedAccountIds).toBe("123456789012");
      expect(backToAws?.gcpConfig).toBeNull();
    });

    test("should overwrite the config in place when the method stays the same", async () => {
      // Setup
      const { resourceAuthBindingStore, newResource } = await setup();
      const resource = await newResource(ResourceType.Kmip);
      const binding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Aws, config: aws() });
      await resourceAuthBindingStore.insert(binding);
      const before = await resourceAuthBindingStore.findById(binding.id);

      // Action
      binding.changeMethod(
        ResourceAuthMethodType.Aws,
        AwsAuthConfig.create({ allowedAccountIds: "999999999999", allowedPrincipalArns: "" })
      );
      await resourceAuthBindingStore.save(binding);
      const after = await resourceAuthBindingStore.findById(binding.id);

      // Assert
      expect(after?.awsConfig?.allowedAccountIds).toBe("999999999999");
      expect(after?.awsConfig?.allowedPrincipalArns).toBe("");
      expect(after?.awsConfig?.id).toBe(before?.awsConfig?.id);
    });

    test("should list the Kubernetes bindings reviewed through a gateway or pool", async () => {
      // Setup
      const { resourceAuthBindingStore, newResource, newGateway, newGatewayPool } = await setup();
      const gatewayId = await newGateway();
      const otherGatewayId = await newGateway();
      const poolId = await newGatewayPool();
      const viaGateway = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Gateway),
        method: ResourceAuthMethodType.Kubernetes,
        config: kubernetes({ gatewayV2Id: gatewayId })
      });
      const viaPool = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Relay),
        method: ResourceAuthMethodType.Kubernetes,
        config: kubernetes({ gatewayPoolId: poolId, tokenReviewMode: KubernetesTokenReviewMode.Gateway })
      });
      const direct = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Gateway),
        method: ResourceAuthMethodType.Kubernetes,
        config: kubernetes()
      });
      const elsewhere = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Gateway),
        method: ResourceAuthMethodType.Kubernetes,
        config: kubernetes({ gatewayV2Id: otherGatewayId })
      });
      const switchedAway = ResourceAuthBinding.create({
        resource: await newResource(ResourceType.Gateway),
        method: ResourceAuthMethodType.Kubernetes,
        config: kubernetes({ gatewayV2Id: gatewayId })
      });
      await Promise.all(
        [viaGateway, viaPool, direct, elsewhere, switchedAway].map((binding) =>
          resourceAuthBindingStore.insert(binding)
        )
      );
      switchedAway.changeMethod(ResourceAuthMethodType.Token, null);
      await resourceAuthBindingStore.save(switchedAway);

      // Action
      const throughGateway = await resourceAuthBindingStore.listKubernetesReviewers({ gatewayId });
      const throughPool = await resourceAuthBindingStore.listKubernetesReviewers({ gatewayPoolId: poolId });
      const throughNothing = await resourceAuthBindingStore.listKubernetesReviewers({ gatewayId: randomUUID() });

      // Assert
      expect(throughGateway.map((binding) => binding.id)).toEqual([viaGateway.id]);
      expect(throughGateway[0].resource).toEqual(viaGateway.resource);
      expect(throughPool.map((binding) => binding.id)).toEqual([viaPool.id]);
      expect(throughNothing).toEqual([]);
    });

    test("should list no Kubernetes reviewers for a gateway or pool id that isn't a UUID", async () => {
      // Setup
      const { resourceAuthBindingStore } = await setup();

      // Action
      const throughGateway = await resourceAuthBindingStore.listKubernetesReviewers({ gatewayId: "not-a-uuid" });
      const throughPool = await resourceAuthBindingStore.listKubernetesReviewers({ gatewayPoolId: "not-a-uuid" });

      // Assert
      expect(throughGateway).toEqual([]);
      expect(throughPool).toEqual([]);
    });
  });
};
