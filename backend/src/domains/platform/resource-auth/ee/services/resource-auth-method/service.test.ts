import { randomUUID } from "node:crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";

import { GcpAuthType, KubernetesTokenReviewMode, ResourceAuthMethodType } from "../../../ce/models/auth-method";
import { ResourceType, TResourceRef } from "../../../ce/models/resource-ref";
import { TBindAuthMethodInput, TKubernetesConfigInput } from "../../../ce/services/dependencies";
import { ResourceAuthBinding } from "../../models/resource-auth-binding";
import { buildResourceAuth, recordingProxyResolver } from "../../testing/build-resource-auth";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const ORG_ID = "org-id";
const HOST = "https://k8s.example.com";
const OTHER_HOST = "https://k8s-2.example.com";

const gateway = (): TResourceRef => ({ type: ResourceType.Gateway, id: randomUUID() });

const kubernetesInput = (overrides: Partial<TKubernetesConfigInput> = {}) => ({
  method: ResourceAuthMethodType.Kubernetes as const,
  kubernetesHost: HOST,
  allowedNamespaces: "default",
  allowedNames: "gateway",
  allowedAudience: "",
  verifyTlsCertificate: true,
  ...overrides
});

const awsInput = {
  method: ResourceAuthMethodType.Aws as const,
  allowedPrincipalArns: "arn:aws:iam::123456789012:role/gateway",
  allowedAccountIds: "123456789012"
};

const setup = () => {
  const h = buildResourceAuth();
  const bind = (resource: TResourceRef, authMethod: TBindAuthMethodInput) =>
    h.transactionRunner.run(({ tx }) => h.resourceAuthMethodService.within(tx).bind({ resource, authMethod }));
  const storedKubernetes = async (resource: TResourceRef) =>
    (await h.resourceAuthBindingStore.findByResource(resource))?.kubernetesConfig ?? null;
  const decrypt = async (blob: Buffer | null) => {
    if (!blob) return null;
    const { decryptor } = await h.kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    return decryptor({ cipherTextBlob: blob }).toString();
  };
  // A Kubernetes binding saved through setMethod, so its secrets are encrypted as the real path stores them.
  const seedKubernetes = async (resource: TResourceRef, overrides: Partial<TKubernetesConfigInput> = {}) => {
    await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ caCertificate: "stored-ca", tokenReviewerJwt: "stored-jwt", ...overrides })
    });
    h.kubernetesClient.probes.length = 0;
    h.kubernetesClient.directExecutors.length = 0;
    h.kubernetesClient.hostChecks.length = 0;
  };
  return { h, bind, storedKubernetes, decrypt, seedKubernetes };
};

describe("ResourceAuthMethodService.getView", () => {
  test("should return null when nothing is configured", async () => {
    // Setup
    const { h } = setup();

    // Action
    const view = await h.resourceAuthMethodService.getView({
      resource: gateway(),
      orgId: ORG_ID,
      legacyIdentityId: null
    });

    // Assert
    expect(view).toBeNull();
  });

  test("should return the identity view with its name for a legacy identity-bound resource", async () => {
    // Setup
    const { h, bind } = setup();
    const resource = gateway();
    await bind(resource, { method: ResourceAuthMethodType.Token });
    h.legacyIdentityNameStore.addIdentity("identity-1", "gateway-identity");

    // Action
    const view = await h.resourceAuthMethodService.getView({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: "identity-1"
    });

    // Assert
    expect(view).toEqual({
      method: ResourceAuthMethodType.Identity,
      config: { identityId: "identity-1", identityName: "gateway-identity" }
    });
  });

  test("should return a null name for an identity that no longer exists", async () => {
    // Setup
    const { h } = setup();

    // Action
    const view = await h.resourceAuthMethodService.getView({
      resource: gateway(),
      orgId: ORG_ID,
      legacyIdentityId: "gone"
    });

    // Assert
    expect(view).toEqual({
      method: ResourceAuthMethodType.Identity,
      config: { identityId: "gone", identityName: null }
    });
  });

  test("should show the CA certificate and only the presence of the reviewer JWT", async () => {
    // Setup
    const { h, seedKubernetes } = setup();
    const resource = gateway();
    await seedKubernetes(resource);

    // Action
    const view = await h.resourceAuthMethodService.getView({ resource, orgId: ORG_ID, legacyIdentityId: null });

    // Assert
    expect(view).toMatchObject({
      method: ResourceAuthMethodType.Kubernetes,
      config: {
        kubernetesHost: HOST,
        tokenReviewMode: KubernetesTokenReviewMode.Api,
        gatewayId: null,
        gatewayPoolId: null,
        caCertificate: "stored-ca",
        hasTokenReviewerJwt: true
      }
    });
    expect(JSON.stringify(view)).not.toContain("stored-jwt");
  });

  test("should return the GCP config and an empty config for token", async () => {
    // Setup
    const { h, bind } = setup();
    const gcpResource = gateway();
    const tokenResource: TResourceRef = { type: ResourceType.Relay, id: randomUUID() };
    await bind(gcpResource, {
      method: ResourceAuthMethodType.Gcp,
      config: { type: GcpAuthType.Iam, allowedServiceAccounts: "sa@p.iam", allowedProjects: "", allowedZones: "" }
    });
    await bind(tokenResource, { method: ResourceAuthMethodType.Token });

    // Action
    const gcpView = await h.resourceAuthMethodService.getView({
      resource: gcpResource,
      orgId: ORG_ID,
      legacyIdentityId: null
    });
    const tokenView = await h.resourceAuthMethodService.getView({
      resource: tokenResource,
      orgId: ORG_ID,
      legacyIdentityId: null
    });

    // Assert
    expect(gcpView).toMatchObject({
      method: ResourceAuthMethodType.Gcp,
      config: { type: GcpAuthType.Iam, allowedServiceAccounts: "sa@p.iam" }
    });
    expect(gcpView?.config).toHaveProperty("id");
    expect(tokenView).toEqual({ method: ResourceAuthMethodType.Token, config: {} });
  });

  test.each([
    [ResourceAuthMethodType.Aws, "AWS auth config missing for gateway"],
    [ResourceAuthMethodType.Gcp, "GCP auth config missing for gateway"],
    [ResourceAuthMethodType.Kubernetes, "Kubernetes auth config missing for gateway"]
  ] as const)("should refuse a %s binding whose config is missing", async (method, message) => {
    // Setup
    const { h } = setup();
    const resource = gateway();
    const now = new Date();
    await h.resourceAuthBindingStore.insert(
      ResourceAuthBinding.restore({ id: randomUUID(), resource, method, config: null, createdAt: now, updatedAt: now })
    );

    // Action
    const view = h.resourceAuthMethodService.getView({ resource, orgId: ORG_ID, legacyIdentityId: null });

    // Assert
    await expect(view).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(view).rejects.toThrow(message);
  });
});

describe("ResourceAuthMethodService.findMethod", () => {
  test("should return null when nothing is configured", async () => {
    // Setup
    const { h } = setup();

    // Action
    const method = await h.resourceAuthMethodService.findMethod(gateway());

    // Assert
    expect(method).toBeNull();
  });

  test.each([ResourceAuthMethodType.Aws, ResourceAuthMethodType.Gcp, ResourceAuthMethodType.Kubernetes] as const)(
    "should return %s for a binding whose config is missing",
    async (method) => {
      // Setup
      const { h } = setup();
      const resource = gateway();
      const now = new Date();
      await h.resourceAuthBindingStore.insert(
        ResourceAuthBinding.restore({
          id: randomUUID(),
          resource,
          method,
          config: null,
          createdAt: now,
          updatedAt: now
        })
      );

      // Action
      const found = await h.resourceAuthMethodService.findMethod(resource);

      // Assert
      expect(found).toBe(method);
    }
  );

  test("should return Kubernetes for a binding whose CA no longer decrypts", async () => {
    // Setup
    const { h, seedKubernetes } = setup();
    const resource = gateway();
    await seedKubernetes(resource);
    const view = h.resourceAuthMethodService.getView({ resource, orgId: "another-org", legacyIdentityId: null });
    await expect(view).rejects.toThrow();

    // Action
    const found = await h.resourceAuthMethodService.findMethod(resource);

    // Assert
    expect(found).toBe(ResourceAuthMethodType.Kubernetes);
  });
});

describe("ResourceAuthMethodService.setMethod", () => {
  test("should refuse a legacy identity-bound resource", async () => {
    // Setup
    const { h } = setup();
    const resource = gateway();

    // Action
    const result = h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: "identity-1",
      authMethod: awsInput
    });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow(
      "This gateway is using legacy machine identity auth. Create a new gateway with the desired auth method instead of migrating this one."
    );
    expect(await h.resourceAuthBindingStore.findByResource(resource)).toBeNull();
  });

  test("should name the resource type in the identity refusal", async () => {
    // Setup
    const { h } = setup();

    // Action
    const result = h.resourceAuthMethodService.setMethod({
      resource: { type: ResourceType.Kmip, id: randomUUID() },
      orgId: ORG_ID,
      legacyIdentityId: "identity-1",
      authMethod: awsInput
    });

    // Assert
    await expect(result).rejects.toThrow(
      "This kmip server is using legacy machine identity auth. Create a new kmip server with the desired auth method instead of migrating this one."
    );
  });

  test("should create a binding when none exists and return its view", async () => {
    // Setup
    const { h } = setup();
    const resource = gateway();

    // Action
    const view = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: awsInput
    });

    // Assert
    expect(view).toMatchObject({
      method: ResourceAuthMethodType.Aws,
      config: { allowedPrincipalArns: awsInput.allowedPrincipalArns, allowedAccountIds: "123456789012" }
    });
    expect((await h.resourceAuthBindingStore.findByResource(resource))?.method).toBe(ResourceAuthMethodType.Aws);
  });

  test("should drop pending enrollment tokens when switching away from token", async () => {
    // Setup
    const { h, bind } = setup();
    const resource = gateway();
    await bind(resource, { method: ResourceAuthMethodType.Token });
    await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });
    const binding = await h.resourceAuthBindingStore.findByResource(resource);

    // Action
    await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: awsInput
    });

    // Assert
    expect(await h.enrollmentTokenStore.hasPending(binding!.id)).toBe(false);
  });

  test("should keep the config id when the method is unchanged", async () => {
    // Setup
    const { h } = setup();
    const resource = gateway();
    const first = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: awsInput
    });

    // Action
    const second = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: { ...awsInput, allowedAccountIds: "999999999999" }
    });

    // Assert
    expect(second.config).toMatchObject({ allowedAccountIds: "999999999999" });
    expect((second.config as { id: string }).id).toBe((first.config as { id: string }).id);
  });

  test("should store null secrets when switching in to Kubernetes with them omitted", async () => {
    // Setup
    const { h, bind, storedKubernetes } = setup();
    const resource = gateway();
    await bind(resource, { method: ResourceAuthMethodType.Token });

    // Action
    const view = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput()
    });

    // Assert
    const stored = await storedKubernetes(resource);
    expect(stored?.encryptedKubernetesCaCertificate).toBeNull();
    expect(stored?.encryptedKubernetesTokenReviewerJwt).toBeNull();
    expect(view.config).toMatchObject({ caCertificate: "", hasTokenReviewerJwt: false });
    expect(h.kubernetesClient.hostChecks).toEqual([HOST]);
    expect(h.kubernetesClient.probes).toEqual([
      { target: HOST, tokenReviewerJwt: undefined, isGatewayReviewer: false }
    ]);
  });

  test("should carry the stored CA and reviewer JWT over when the destination is unchanged", async () => {
    // Setup
    const { h, seedKubernetes, storedKubernetes, decrypt } = setup();
    const resource = gateway();
    await seedKubernetes(resource);

    // Action
    const view = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ allowedNamespaces: "infra" })
    });

    // Assert
    expect(h.kubernetesClient.directExecutors).toEqual([
      { kubernetesHost: HOST, caCertificate: "stored-ca", verifyTlsCertificate: true }
    ]);
    expect(h.kubernetesClient.probes).toEqual([
      { target: HOST, tokenReviewerJwt: "stored-jwt", isGatewayReviewer: false }
    ]);
    const stored = await storedKubernetes(resource);
    expect(await decrypt(stored!.encryptedKubernetesCaCertificate)).toBe("stored-ca");
    expect(await decrypt(stored!.encryptedKubernetesTokenReviewerJwt)).toBe("stored-jwt");
    expect(view.config).toMatchObject({
      allowedNamespaces: "infra",
      caCertificate: "stored-ca",
      hasTokenReviewerJwt: true
    });
  });

  test("should carry the CA but drop the reviewer JWT when the host changes", async () => {
    // Setup
    const { h, seedKubernetes, storedKubernetes, decrypt } = setup();
    const resource = gateway();
    await seedKubernetes(resource);

    // Action
    const view = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ kubernetesHost: OTHER_HOST })
    });

    // Assert
    expect(h.kubernetesClient.directExecutors).toEqual([
      { kubernetesHost: OTHER_HOST, caCertificate: "stored-ca", verifyTlsCertificate: true }
    ]);
    expect(h.kubernetesClient.probes).toEqual([
      { target: OTHER_HOST, tokenReviewerJwt: undefined, isGatewayReviewer: false }
    ]);
    const stored = await storedKubernetes(resource);
    expect(await decrypt(stored!.encryptedKubernetesCaCertificate)).toBe("stored-ca");
    expect(stored!.encryptedKubernetesTokenReviewerJwt).toBeNull();
    expect(view.config).toMatchObject({ kubernetesHost: OTHER_HOST, hasTokenReviewerJwt: false });
  });

  test("should drop the reviewer JWT when TLS verification or the CA changes, a cleared CA included", async () => {
    // Setup
    const { h, seedKubernetes, storedKubernetes } = setup();
    const tlsResource = gateway();
    const caResource = gateway();
    const clearedCaResource = gateway();
    await seedKubernetes(tlsResource);
    await seedKubernetes(caResource);
    await seedKubernetes(clearedCaResource);

    // Action
    await h.resourceAuthMethodService.setMethod({
      resource: tlsResource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ verifyTlsCertificate: false })
    });
    await h.resourceAuthMethodService.setMethod({
      resource: caResource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ caCertificate: "new-ca" })
    });
    await h.resourceAuthMethodService.setMethod({
      resource: clearedCaResource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ caCertificate: "" })
    });

    // Assert
    const clearedCa = await storedKubernetes(clearedCaResource);
    expect(clearedCa?.encryptedKubernetesCaCertificate).toBeNull();
    expect(clearedCa?.encryptedKubernetesTokenReviewerJwt).toBeNull();
    expect((await storedKubernetes(tlsResource))?.encryptedKubernetesTokenReviewerJwt).toBeNull();
    expect((await storedKubernetes(caResource))?.encryptedKubernetesTokenReviewerJwt).toBeNull();
  });

  test("should keep the reviewer JWT when a new one is sent with a new host", async () => {
    // Setup
    const { h, seedKubernetes, storedKubernetes, decrypt } = setup();
    const resource = gateway();
    await seedKubernetes(resource);

    // Action
    await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ kubernetesHost: OTHER_HOST, tokenReviewerJwt: "new-jwt" })
    });

    // Assert
    expect(h.kubernetesClient.probes[0].tokenReviewerJwt).toBe("new-jwt");
    expect(await decrypt((await storedKubernetes(resource))!.encryptedKubernetesTokenReviewerJwt)).toBe("new-jwt");
  });

  test("should clear a secret sent as an empty string and keep one left undefined", async () => {
    // Setup
    const { h, seedKubernetes, storedKubernetes, decrypt } = setup();
    const resource = gateway();
    await seedKubernetes(resource);

    // Action
    const view = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ tokenReviewerJwt: "" })
    });

    // Assert
    const stored = await storedKubernetes(resource);
    expect(stored!.encryptedKubernetesTokenReviewerJwt).toBeNull();
    expect(await decrypt(stored!.encryptedKubernetesCaCertificate)).toBe("stored-ca");
    expect(view.config).toMatchObject({ caCertificate: "stored-ca", hasTokenReviewerJwt: false });
  });

  test("should refuse a proxied config when no resolver is given, and save nothing", async () => {
    // Setup
    const { h, seedKubernetes, storedKubernetes } = setup();
    const resource = gateway();
    await seedKubernetes(resource);

    // Action
    const result = h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ gatewayV2Id: "proxy-gateway" })
    });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow(
      "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it."
    );
    expect((await storedKubernetes(resource))?.gatewayV2Id).toBeNull();
    expect(h.kubernetesClient.probes).toEqual([]);
  });

  test("should route a proxied config through the resolver without checking the host", async () => {
    // Setup
    const { h, storedKubernetes } = setup();
    const resource = gateway();
    const { resolver, calls } = recordingProxyResolver();
    h.kubernetesClient.refusedHosts.add("https://10.0.0.1");

    // Action
    const view = await h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({
        kubernetesHost: "https://10.0.0.1",
        gatewayPoolId: "pool-1",
        caCertificate: "ca",
        tokenReviewerJwt: "jwt"
      }),
      proxyResolver: resolver
    });

    // Assert
    expect(calls).toEqual([
      {
        orgId: ORG_ID,
        gatewayV2Id: null,
        gatewayPoolId: "pool-1",
        kubernetesHost: "https://10.0.0.1",
        caCertificate: "ca",
        verifyTlsCertificate: true
      }
    ]);
    expect(h.kubernetesClient.hostChecks).toEqual([]);
    expect(h.kubernetesClient.probes).toEqual([
      { target: "https://10.0.0.1", tokenReviewerJwt: "jwt", isGatewayReviewer: false }
    ]);
    expect((await storedKubernetes(resource))?.gatewayPoolId).toBe("pool-1");
    expect(view.config).toMatchObject({ gatewayPoolId: "pool-1", gatewayId: null });
  });

  test("should send no host to the resolver in gateway review mode", async () => {
    // Setup
    const { h } = setup();
    const { resolver, calls } = recordingProxyResolver();

    // Action
    const view = await h.resourceAuthMethodService.setMethod({
      resource: gateway(),
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({
        kubernetesHost: undefined,
        tokenReviewMode: KubernetesTokenReviewMode.Gateway,
        gatewayV2Id: "reviewer-gateway"
      }),
      proxyResolver: resolver
    });

    // Assert
    expect(calls[0]).toMatchObject({ gatewayV2Id: "reviewer-gateway", kubernetesHost: undefined });
    expect(h.kubernetesClient.probes).toEqual([
      {
        target: "the Kubernetes API server via the selected gateway",
        tokenReviewerJwt: undefined,
        isGatewayReviewer: true
      }
    ]);
    expect(view.config).toMatchObject({
      kubernetesHost: "",
      tokenReviewMode: KubernetesTokenReviewMode.Gateway,
      gatewayId: "reviewer-gateway"
    });
  });

  test("should refuse a host the Kubernetes client refuses, and save nothing", async () => {
    // Setup
    const { h } = setup();
    const resource = gateway();
    h.kubernetesClient.refusedHosts.add(HOST);

    // Action
    const result = h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput()
    });

    // Assert
    await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    expect(await h.resourceAuthBindingStore.findByResource(resource)).toBeNull();
  });

  test("should save nothing when the reachability probe fails", async () => {
    // Setup
    const { h, seedKubernetes, storedKubernetes } = setup();
    const resource = gateway();
    await seedKubernetes(resource);
    h.kubernetesClient.unreachable = new RuleViolationError({ message: "unreachable" });

    // Action
    const result = h.resourceAuthMethodService.setMethod({
      resource,
      orgId: ORG_ID,
      legacyIdentityId: null,
      authMethod: kubernetesInput({ kubernetesHost: OTHER_HOST })
    });

    // Assert
    await expect(result).rejects.toThrow("unreachable");
    expect((await storedKubernetes(resource))?.kubernetesHost).toBe(HOST);
  });
});

describe("ResourceAuthMethodService.preflightKubernetes", () => {
  test("should check the host and probe with the given reviewer JWT", async () => {
    // Setup
    const { h } = setup();

    // Action
    await h.resourceAuthMethodService.preflightKubernetes({
      orgId: ORG_ID,
      config: { kubernetesHost: HOST, verifyTlsCertificate: true, tokenReviewerJwt: "jwt" }
    });

    // Assert
    expect(h.kubernetesClient.hostChecks).toEqual([HOST]);
    expect(h.kubernetesClient.probes).toEqual([{ target: HOST, tokenReviewerJwt: "jwt", isGatewayReviewer: false }]);
  });

  test("should refuse a direct config with no host", async () => {
    // Setup
    const { h } = setup();

    // Action
    const result = h.resourceAuthMethodService.preflightKubernetes({
      orgId: ORG_ID,
      config: { verifyTlsCertificate: true }
    });

    // Assert
    await expect(result).rejects.toThrow("A Kubernetes host is required unless the review runs via a gateway.");
  });

  test("should refuse a proxied reviewer-JWT config with no host", async () => {
    // Setup
    const { h } = setup();
    const { resolver, calls } = recordingProxyResolver();

    // Action
    const result = h.resourceAuthMethodService.preflightKubernetes({
      orgId: ORG_ID,
      config: { verifyTlsCertificate: true, gatewayV2Id: "proxy-gateway" },
      proxyResolver: resolver
    });

    // Assert
    await expect(result).rejects.toThrow(
      "A Kubernetes host is required when the review mode is the token reviewer JWT."
    );
    expect(calls).toEqual([]);
  });
});

describe("ResourceAuthMethodService.encryptKubernetesSecrets", () => {
  test("should return nothing when no secret is given", async () => {
    // Setup
    const { h } = setup();

    // Action
    const secrets = await h.resourceAuthMethodService.encryptKubernetesSecrets(ORG_ID, {});

    // Assert
    expect(secrets).toEqual({});
  });

  test("should encrypt a value, map an empty string to null and leave an undefined one out", async () => {
    // Setup
    const { h, decrypt } = setup();

    // Action
    const secrets = await h.resourceAuthMethodService.encryptKubernetesSecrets(ORG_ID, { caCertificate: "ca" });
    const cleared = await h.resourceAuthMethodService.encryptKubernetesSecrets(ORG_ID, { tokenReviewerJwt: "" });

    // Assert
    expect(await decrypt(secrets.encryptedKubernetesCaCertificate!)).toBe("ca");
    expect(secrets).not.toHaveProperty("encryptedKubernetesTokenReviewerJwt");
    expect(cleared).toEqual({ encryptedKubernetesTokenReviewerJwt: null });
  });
});

describe("ResourceAuthMethodService.canRevoke", () => {
  test("should refuse a legacy identity-bound resource even with a live token", async () => {
    // Setup
    const { h } = setup();

    // Action
    const canRevoke = await h.resourceAuthMethodService.canRevoke({
      resource: gateway(),
      tokenVersion: 3,
      legacyIdentityId: "identity-1"
    });

    // Assert
    expect(canRevoke).toBe(false);
  });

  test("should allow a resource with a live access token", async () => {
    // Setup
    const { h } = setup();

    // Action
    const canRevoke = await h.resourceAuthMethodService.canRevoke({
      resource: gateway(),
      tokenVersion: 1,
      legacyIdentityId: null
    });

    // Assert
    expect(canRevoke).toBe(true);
  });

  test("should allow a never-enrolled token resource only while a token is pending", async () => {
    // Setup
    const { h, bind } = setup();
    const resource = gateway();
    await bind(resource, { method: ResourceAuthMethodType.Token });
    const before = await h.resourceAuthMethodService.canRevoke({ resource, tokenVersion: 0, legacyIdentityId: null });
    await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });

    // Action
    const after = await h.resourceAuthMethodService.canRevoke({ resource, tokenVersion: 0, legacyIdentityId: null });

    // Assert
    expect(before).toBe(false);
    expect(after).toBe(true);
  });

  test("should refuse a never-enrolled resource on another method or with no binding", async () => {
    // Setup
    const { h, bind } = setup();
    const awsResource = gateway();
    await bind(awsResource, {
      method: ResourceAuthMethodType.Aws,
      config: { allowedPrincipalArns: "", allowedAccountIds: "123456789012" }
    });

    // Action
    const aws = await h.resourceAuthMethodService.canRevoke({
      resource: awsResource,
      tokenVersion: 0,
      legacyIdentityId: null
    });
    const unbound = await h.resourceAuthMethodService.canRevoke({
      resource: gateway(),
      tokenVersion: 0,
      legacyIdentityId: null
    });

    // Assert
    expect(aws).toBe(false);
    expect(unbound).toBe(false);
  });
});

describe("ResourceAuthMethodService.listKubernetesReviewers", () => {
  test("should list the resources reviewing through a gateway or a pool", async () => {
    // Setup
    const { h, bind } = setup();
    const throughGateway = gateway();
    const throughPool = gateway();
    const kubernetesConfig = {
      kubernetesHost: HOST,
      allowedNamespaces: "default",
      allowedNames: "",
      allowedAudience: "",
      verifyTlsCertificate: true
    };
    await bind(throughGateway, {
      method: ResourceAuthMethodType.Kubernetes,
      config: { ...kubernetesConfig, gatewayV2Id: "reviewer" }
    });
    await bind(throughPool, {
      method: ResourceAuthMethodType.Kubernetes,
      config: { ...kubernetesConfig, gatewayPoolId: "pool-1" }
    });

    // Action
    const byGateway = await h.resourceAuthMethodService.listKubernetesReviewers({ gatewayId: "reviewer" });
    const byPool = await h.resourceAuthMethodService.listKubernetesReviewers({ gatewayPoolId: "pool-1" });

    // Assert
    expect(byGateway).toEqual([throughGateway]);
    expect(byPool).toEqual([throughPool]);
  });
});

describe("ResourceAuthMethodService.findKubernetesProxyOf", () => {
  test("should return the proxy of a Kubernetes binding and null for any other", async () => {
    // Setup
    const { h, bind } = setup();
    const proxied = gateway();
    const token = gateway();
    await bind(proxied, {
      method: ResourceAuthMethodType.Kubernetes,
      config: {
        kubernetesHost: HOST,
        allowedNamespaces: "default",
        allowedNames: "",
        allowedAudience: "",
        verifyTlsCertificate: true,
        gatewayV2Id: "reviewer"
      }
    });
    await bind(token, { method: ResourceAuthMethodType.Token });

    // Action
    const proxy = await h.resourceAuthMethodService.findKubernetesProxyOf(proxied);
    const none = await h.resourceAuthMethodService.findKubernetesProxyOf(token);
    const unbound = await h.resourceAuthMethodService.findKubernetesProxyOf(gateway());

    // Assert
    expect(proxy).toEqual({
      gatewayV2Id: "reviewer",
      gatewayPoolId: null,
      tokenReviewMode: KubernetesTokenReviewMode.Api
    });
    expect(none).toBeNull();
    expect(unbound).toBeNull();
  });
});

describe("ResourceAuthMethodService.within", () => {
  test("should bind a resource with its pre-encrypted Kubernetes secrets", async () => {
    // Setup
    const { h, bind, storedKubernetes, decrypt } = setup();
    const resource = gateway();
    const secrets = await h.resourceAuthMethodService.encryptKubernetesSecrets(ORG_ID, { caCertificate: "ca" });

    // Action
    await bind(resource, {
      method: ResourceAuthMethodType.Kubernetes,
      config: {
        kubernetesHost: "",
        allowedNamespaces: "default",
        allowedNames: "",
        allowedAudience: "",
        verifyTlsCertificate: true,
        ...secrets
      }
    });

    // Assert
    const stored = await storedKubernetes(resource);
    expect(stored?.kubernetesHost).toBeNull();
    expect(stored?.tokenReviewMode).toBe(KubernetesTokenReviewMode.Api);
    expect(await decrypt(stored!.encryptedKubernetesCaCertificate)).toBe("ca");
    expect(stored?.encryptedKubernetesTokenReviewerJwt).toBeNull();
  });

  test("should consume an enrollment token once and refuse the second use", async () => {
    // Setup
    const { h, bind } = setup();
    const resource = gateway();
    await bind(resource, { method: ResourceAuthMethodType.Token });
    const { id } = await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });
    const consume = () =>
      h.transactionRunner.run(({ tx }) => h.resourceAuthMethodService.within(tx).consumeEnrollmentToken(id));
    await consume();

    // Action
    const second = consume();

    // Assert
    await expect(second).rejects.toThrow(RuleViolationError);
    await expect(second).rejects.toThrow("Enrollment token has already been used");
  });

  test("should drop pending tokens and do nothing for an unbound resource", async () => {
    // Setup
    const { h, bind } = setup();
    const resource = gateway();
    await bind(resource, { method: ResourceAuthMethodType.Token });
    await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });
    const binding = await h.resourceAuthBindingStore.findByResource(resource);

    // Action
    await h.transactionRunner.run(async ({ tx }) => {
      await h.resourceAuthMethodService.within(tx).dropPendingTokens(resource);
      await h.resourceAuthMethodService.within(tx).dropPendingTokens(gateway());
    });

    // Assert
    expect(await h.enrollmentTokenStore.hasPending(binding!.id)).toBe(false);
  });

  test("should roll back with the outer run when it throws", async () => {
    // Setup
    const { h, bind } = setup();
    const tokenResource = gateway();
    const newResource = gateway();
    await bind(tokenResource, { method: ResourceAuthMethodType.Token });
    const { id } = await h.resourceTokenService.mintEnrollmentToken({ resource: tokenResource, orgId: ORG_ID });
    const binding = await h.resourceAuthBindingStore.findByResource(tokenResource);

    // Action
    const result = h.transactionRunner.run(async ({ tx }) => {
      const joined = h.resourceAuthMethodService.within(tx);
      await joined.consumeEnrollmentToken(id);
      await joined.bind({ resource: newResource, authMethod: { method: ResourceAuthMethodType.Token } });
      throw new Error("outer fails");
    });

    // Assert
    await expect(result).rejects.toThrow("outer fails");
    expect(await h.enrollmentTokenStore.hasPending(binding!.id)).toBe(true);
    expect(await h.resourceAuthBindingStore.findByResource(newResource)).toBeNull();
  });
});
