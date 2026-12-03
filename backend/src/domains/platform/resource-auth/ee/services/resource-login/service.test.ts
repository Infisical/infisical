import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { crypto } from "@app/lib/crypto/cryptography";

import { GcpAuthType, KubernetesTokenReviewMode, ResourceAuthMethodType } from "../../../ce/models/auth-method";
import { ResourceType, TResourceRef } from "../../../ce/models/resource-ref";
import { TKubernetesProxyResolver, TKubernetesRequestExecutor } from "../../../ce/services/dependencies";
import { AwsAuthConfig } from "../../models/aws-auth-config";
import { EnrollmentToken } from "../../models/enrollment-token";
import { GcpAuthConfig } from "../../models/gcp-auth-config";
import { KubernetesAuthConfig, TKubernetesAuthConfigRecord } from "../../models/kubernetes-auth-config";
import { ResourceAuthBinding, TAuthConfig } from "../../models/resource-auth-binding";
import { FakeAwsStsClient } from "../../testing/fake-aws-sts-client";
import { FakeGcpTokenClient } from "../../testing/fake-gcp-token-client";
import { FakeKubernetesClient } from "../../testing/fake-kubernetes-client";
import { InMemoryEnrollmentTokenStore } from "../../testing/in-memory-enrollment-token-store";
import { InMemoryResourceAuthBindingStore } from "../../testing/in-memory-resource-auth-binding-store";
import { TEnrollmentTokenStore } from "../dependencies";
import { ResourceLoginService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const ORG_ID = "org-id";
const GATEWAY: TResourceRef = { type: ResourceType.Gateway, id: "4f0c1a52-0d4f-4a8e-9d2b-6d7f3c1e9a10" };
const RESOURCE_NAME = "gateway-one";
const SERVICE_ACCOUNT = "gateway@my-project.iam.gserviceaccount.com";
const errorContext = { resourceId: GATEWAY.id, orgId: ORG_ID, resourceName: RESOURCE_NAME };

const setup = () => {
  const resourceAuthBindingStore = new InMemoryResourceAuthBindingStore();
  const enrollmentTokenStore = new InMemoryEnrollmentTokenStore();
  const kms = new FakeKmsCore();
  const awsStsClient = new FakeAwsStsClient();
  const gcpTokenClient = new FakeGcpTokenClient();
  const kubernetesClient = new FakeKubernetesClient();
  const service = new ResourceLoginService(
    resourceAuthBindingStore,
    enrollmentTokenStore,
    kms.kmsDataKeyService,
    awsStsClient,
    gcpTokenClient,
    kubernetesClient
  );

  const bind = async (method: ResourceAuthMethodType, config: TAuthConfig | null, resource = GATEWAY) => {
    const binding = ResourceAuthBinding.create({
      resource,
      method: method as Exclude<ResourceAuthMethodType, ResourceAuthMethodType.Identity>,
      config
    });
    await resourceAuthBindingStore.insert(binding);
    return (await resourceAuthBindingStore.findById(binding.id))!;
  };

  const encrypt = async (plainText: string) => {
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    return encryptor({ plainText: Buffer.from(plainText) }).cipherTextBlob;
  };

  return {
    service,
    resourceAuthBindingStore,
    enrollmentTokenStore,
    kms,
    awsStsClient,
    gcpTokenClient,
    kubernetesClient,
    bind,
    encrypt
  };
};

const awsConfig = (overrides: Partial<{ allowedAccountIds: string; allowedPrincipalArns: string }> = {}) =>
  AwsAuthConfig.create({ allowedAccountIds: "123456789012", allowedPrincipalArns: "", ...overrides });

const gcpConfig = (
  overrides: Partial<{
    type: GcpAuthType;
    allowedServiceAccounts: string;
    allowedProjects: string;
    allowedZones: string;
  }> = {}
) =>
  GcpAuthConfig.create({
    type: GcpAuthType.Gce,
    allowedServiceAccounts: SERVICE_ACCOUNT,
    allowedProjects: "",
    allowedZones: "",
    ...overrides
  });

const kubernetesConfig = (overrides: Partial<TKubernetesAuthConfigRecord> = {}) =>
  KubernetesAuthConfig.create({
    kubernetesHost: "k8s.example.com",
    tokenReviewMode: KubernetesTokenReviewMode.Api,
    gatewayV2Id: null,
    gatewayPoolId: null,
    allowedNamespaces: "infra",
    allowedNames: "",
    allowedAudience: "",
    verifyTlsCertificate: true,
    encryptedKubernetesCaCertificate: null,
    encryptedKubernetesTokenReviewerJwt: null,
    ...overrides
  });

const awsInput = {
  resource: GATEWAY,
  orgId: ORG_ID,
  resourceName: RESOURCE_NAME,
  iamHttpRequestMethod: "POST",
  iamRequestBody: "body",
  iamRequestHeaders: "headers"
};
const gcpInput = { resource: GATEWAY, orgId: ORG_ID, resourceName: RESOURCE_NAME, jwt: "gcp-jwt" };
const kubernetesInput = { resource: GATEWAY, orgId: ORG_ID, resourceName: RESOURCE_NAME, jwt: "sa-jwt" };

// A binding whose config row is gone, as the store would return it.
const insertWithoutConfig = (
  store: InMemoryResourceAuthBindingStore,
  method: ResourceAuthMethodType.Aws | ResourceAuthMethodType.Gcp | ResourceAuthMethodType.Kubernetes
) => {
  const now = new Date();
  return store.insert(
    ResourceAuthBinding.restore({
      id: "8b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      resource: GATEWAY,
      method,
      config: null,
      createdAt: now,
      updatedAt: now
    })
  );
};

const failureOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    return err as Error & { details?: Record<string, unknown> };
  }
  throw new Error("expected a failure");
};

const recordingResolver = () => {
  const calls: Parameters<TKubernetesProxyResolver>[0][] = [];
  const executor: TKubernetesRequestExecutor = async <T>() => ({ status: 200, data: {} as T });
  const resolver: TKubernetesProxyResolver = async (input) => {
    calls.push(input);
    return { executor, target: "the Kubernetes API server via the selected gateway" };
  };
  return { resolver, calls, executor };
};

describe("ResourceLoginService.verifyAws", () => {
  test("should return the config and the verified caller", async () => {
    // Setup
    const ra = setup();
    const binding = await ra.bind(ResourceAuthMethodType.Aws, awsConfig());

    // Action
    const result = await ra.service.verifyAws(awsInput);

    // Assert
    expect(result).toEqual({
      configId: binding.awsConfig!.id,
      principalArn: "arn:aws:iam::123456789012:role/gateway",
      accountId: "123456789012"
    });
    expect(ra.awsStsClient.calls).toEqual([
      { iamHttpRequestMethod: "POST", iamRequestBody: "body", iamRequestHeaders: "headers", errorContext }
    ]);
  });

  test("should refuse a resource with no binding as a method mismatch", async () => {
    // Setup
    const ra = setup();

    // Action
    const err = await failureOf(ra.service.verifyAws(awsInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Gateway is not configured for AWS authentication");
    expect(err.details).toEqual({ reasonCode: "method_mismatch", resourceId: GATEWAY.id, orgId: ORG_ID });
    expect(ra.awsStsClient.calls).toHaveLength(0);
  });

  test("should refuse a resource bound to another method", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Token, null);

    // Action
    const err = await failureOf(ra.service.verifyAws(awsInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.details).toMatchObject({ reasonCode: "method_mismatch" });
  });

  test("should name the resource type in the refusal", async () => {
    // Setup
    const ra = setup();

    // Action
    const err = await failureOf(
      ra.service.verifyAws({ ...awsInput, resource: { type: ResourceType.Kmip, id: GATEWAY.id } })
    );

    // Assert
    expect(err.message).toBe("KMIP server is not configured for AWS authentication");
  });

  test("should refuse a binding whose config row is missing", async () => {
    // Setup
    const ra = setup();
    await insertWithoutConfig(ra.resourceAuthBindingStore, ResourceAuthMethodType.Aws);

    // Action
    const err = await failureOf(ra.service.verifyAws(awsInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Gateway is not configured for AWS authentication");
    expect(err.details).toEqual({ reasonCode: "config_missing", resourceId: GATEWAY.id, orgId: ORG_ID });
  });

  test("should refuse a caller off the account allowlist", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Aws, awsConfig({ allowedAccountIds: "999999999999" }));

    // Action
    const err = await failureOf(ra.service.verifyAws(awsInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Access denied: AWS account ID not allowed.");
    expect(err.details).toMatchObject({ reasonCode: "account_id_not_allowed", ...errorContext });
  });

  test("should refuse a caller off the principal ARN allowlist", async () => {
    // Setup
    const ra = setup();
    await ra.bind(
      ResourceAuthMethodType.Aws,
      awsConfig({ allowedAccountIds: "", allowedPrincipalArns: "arn:aws:iam::123456789012:role/other" })
    );

    // Action
    const err = await failureOf(ra.service.verifyAws(awsInput));

    // Assert
    expect(err.details).toMatchObject({ reasonCode: "principal_arn_not_allowed" });
  });

  test("should refuse a config with no allowlist", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Aws, awsConfig({ allowedAccountIds: "" }));

    // Action
    const err = await failureOf(ra.service.verifyAws(awsInput));

    // Assert
    expect(err.details).toMatchObject({ reasonCode: "no_allowlist_configured" });
  });

  test("should pass on the STS client's refusal", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Aws, awsConfig());
    const refusal = new AuthenticationRefusedError({ message: "STS verification failed" });
    ra.awsStsClient.failure = refusal;

    // Action
    const err = await failureOf(ra.service.verifyAws(awsInput));

    // Assert
    expect(err).toBe(refusal);
  });
});

describe("ResourceLoginService.verifyGcp", () => {
  const computeEngineDetails = { project_id: "my-project", zone: "us-central1-a" };

  test("should verify the token against the resource id and return the caller", async () => {
    // Setup
    const ra = setup();
    const binding = await ra.bind(ResourceAuthMethodType.Gcp, gcpConfig());
    ra.gcpTokenClient.identity = { email: SERVICE_ACCOUNT, computeEngineDetails };

    // Action
    const result = await ra.service.verifyGcp(gcpInput);

    // Assert
    expect(result).toEqual({
      configId: binding.gcpConfig!.id,
      serviceAccountEmail: SERVICE_ACCOUNT,
      projectId: "my-project",
      zone: "us-central1-a"
    });
    expect(ra.gcpTokenClient.calls).toEqual([{ type: "gce", jwt: "gcp-jwt", audience: GATEWAY.id, errorContext }]);
  });

  test("should verify an iam config as a signed JWT", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Gcp, gcpConfig({ type: GcpAuthType.Iam }));

    // Action
    await ra.service.verifyGcp(gcpInput);

    // Assert
    expect(ra.gcpTokenClient.calls[0].type).toBe("iam");
  });

  test("should refuse a resource bound to another method", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Aws, awsConfig());

    // Action
    const err = await failureOf(ra.service.verifyGcp(gcpInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Gateway is not configured for GCP authentication");
    expect(err.details).toEqual({ reasonCode: "method_mismatch", resourceId: GATEWAY.id, orgId: ORG_ID });
    expect(ra.gcpTokenClient.calls).toHaveLength(0);
  });

  test("should refuse a binding whose config row is missing", async () => {
    // Setup
    const ra = setup();
    await insertWithoutConfig(ra.resourceAuthBindingStore, ResourceAuthMethodType.Gcp);

    // Action
    const err = await failureOf(ra.service.verifyGcp(gcpInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Gateway is not configured for GCP authentication");
    expect(err.details).toEqual({ reasonCode: "config_missing", resourceId: GATEWAY.id, orgId: ORG_ID });
  });

  // The allowlist rules live on GcpAuthConfig; these run each case through the login.
  test.each([
    ["refuse a config with no allowlist at all", { type: GcpAuthType.Gce }, {}, "no_allowlist_configured"],
    [
      "refuse a service account off the allowlist",
      { allowedServiceAccounts: "other@x.iam.gserviceaccount.com" },
      {},
      "service_account_not_allowed"
    ],
    ["refuse a zone-only config", { allowedZones: "us-central1-a" }, {}, "no_allowlist_configured"],
    [
      "refuse a zone-only config even when the zone matches",
      { allowedZones: "us-central1-a,europe-west1-b" },
      {},
      "no_allowlist_configured"
    ],
    ["refuse a project off the allowlist", { allowedProjects: "other-project" }, {}, "project_not_allowed"],
    [
      "refuse a zone off the allowlist",
      { allowedServiceAccounts: SERVICE_ACCOUNT, allowedZones: "europe-west1-b" },
      {},
      "zone_not_allowed"
    ],
    [
      "refuse a project allowlist when the token carries no Compute Engine details",
      { allowedProjects: "my-project" },
      { noComputeEngine: true },
      "compute_engine_details_missing"
    ],
    [
      "refuse a project allowlist on an IAM-signed token",
      { type: GcpAuthType.Iam, allowedProjects: "my-project" },
      { noComputeEngine: true },
      "compute_engine_details_missing"
    ]
  ])("should %s", async (_name, config, { noComputeEngine }: { noComputeEngine?: boolean }, reasonCode) => {
    // Setup
    const ra = setup();
    await ra.bind(
      ResourceAuthMethodType.Gcp,
      gcpConfig({ allowedServiceAccounts: "", allowedProjects: "", allowedZones: "", ...config })
    );
    ra.gcpTokenClient.identity = noComputeEngine
      ? { email: SERVICE_ACCOUNT }
      : { email: SERVICE_ACCOUNT, computeEngineDetails };

    // Action
    const err = await failureOf(ra.service.verifyGcp(gcpInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.details).toMatchObject({ reasonCode, resourceId: GATEWAY.id, orgId: ORG_ID });
  });

  test.each([
    [
      "accept a Compute Engine default service account",
      { allowedServiceAccounts: "846740905972-compute@developer.gserviceaccount.com" },
      { email: "846740905972-compute@developer.gserviceaccount.com" }
    ],
    [
      "accept a service account on the allowlist",
      { allowedServiceAccounts: `other@x.iam.gserviceaccount.com, ${SERVICE_ACCOUNT}` },
      { email: SERVICE_ACCOUNT, computeEngineDetails }
    ],
    [
      "accept a zone alongside a service account",
      { allowedServiceAccounts: SERVICE_ACCOUNT, allowedZones: "us-central1-a" },
      { email: SERVICE_ACCOUNT, computeEngineDetails }
    ],
    [
      "accept a matching project and zone",
      { allowedServiceAccounts: "", allowedProjects: "my-project", allowedZones: "us-central1-a" },
      { email: SERVICE_ACCOUNT, computeEngineDetails }
    ],
    [
      "accept an IAM-signed token restricted by service account alone",
      { type: GcpAuthType.Iam, allowedServiceAccounts: SERVICE_ACCOUNT },
      { email: SERVICE_ACCOUNT }
    ]
  ])("should %s", async (_name, config, identity) => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Gcp, gcpConfig(config));
    ra.gcpTokenClient.identity = identity;

    // Action
    const result = await ra.service.verifyGcp(gcpInput);

    // Assert
    expect(result.serviceAccountEmail).toBe(identity.email);
  });
});

describe("ResourceLoginService.verifyKubernetes", () => {
  test("should review the token directly with the decrypted CA and reviewer token", async () => {
    // Setup
    const ra = setup();
    const binding = await ra.bind(
      ResourceAuthMethodType.Kubernetes,
      kubernetesConfig({
        encryptedKubernetesCaCertificate: await ra.encrypt("ca-pem"),
        encryptedKubernetesTokenReviewerJwt: await ra.encrypt("reviewer-jwt"),
        allowedAudience: "infisical"
      })
    );
    ra.kubernetesClient.reviewed = { namespace: "infra", serviceAccountName: "gateway", audiences: ["infisical"] };

    // Action
    const result = await ra.service.verifyKubernetes(kubernetesInput);

    // Assert
    expect(result).toEqual({
      configId: binding.kubernetesConfig!.id,
      namespace: "infra",
      serviceAccountName: "gateway"
    });
    expect(ra.kubernetesClient.directExecutors).toEqual([
      { kubernetesHost: "k8s.example.com", caCertificate: "ca-pem", verifyTlsCertificate: true }
    ]);
    expect(ra.kubernetesClient.reviews[0]).toMatchObject({
      jwt: "sa-jwt",
      target: "k8s.example.com",
      tokenReviewerJwt: "reviewer-jwt",
      isGatewayReviewer: false,
      allowedAudience: "infisical",
      errorContext
    });
  });

  test("should not ask KMS for a key when nothing is encrypted", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Kubernetes, kubernetesConfig());
    const cipherPair = vi.spyOn(ra.kms.kmsDataKeyService, "createCipherPairWithDataKey");

    // Action
    await ra.service.verifyKubernetes(kubernetesInput);

    // Assert
    expect(cipherPair).not.toHaveBeenCalled();
    expect(ra.kubernetesClient.reviews[0]).toMatchObject({ tokenReviewerJwt: "" });
    expect(ra.kubernetesClient.directExecutors[0].caCertificate).toBe("");
  });

  test("should review from Infisical when gateway mode is stored without a proxy", async () => {
    // Setup
    const ra = setup();
    await ra.bind(
      ResourceAuthMethodType.Kubernetes,
      kubernetesConfig({ tokenReviewMode: KubernetesTokenReviewMode.Gateway })
    );

    // Action
    await ra.service.verifyKubernetes(kubernetesInput);

    // Assert
    expect(ra.kubernetesClient.directExecutors).toHaveLength(1);
    expect(ra.kubernetesClient.reviews[0].isGatewayReviewer).toBe(false);
  });

  test("should refuse a direct config with no host", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Kubernetes, kubernetesConfig({ kubernetesHost: null }));

    // Action
    const err = await failureOf(ra.service.verifyKubernetes(kubernetesInput));

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe("A Kubernetes host is required unless the review runs via a gateway.");
  });

  test("should refuse a proxied config when no proxy resolver is given", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Kubernetes, kubernetesConfig({ gatewayV2Id: "proxy-gateway-id" }));

    // Action
    const err = await failureOf(ra.service.verifyKubernetes(kubernetesInput));

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe(
      "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it."
    );
    expect(ra.kubernetesClient.reviews).toHaveLength(0);
  });

  test("should refuse a proxied reviewer JWT config with no host before resolving the proxy", async () => {
    // Setup
    const ra = setup();
    await ra.bind(
      ResourceAuthMethodType.Kubernetes,
      kubernetesConfig({ gatewayPoolId: "pool-id", kubernetesHost: null })
    );
    const { resolver, calls } = recordingResolver();

    // Action
    const err = await failureOf(ra.service.verifyKubernetes({ ...kubernetesInput, proxyResolver: resolver }));

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe("A Kubernetes host is required when the review mode is the token reviewer JWT.");
    expect(calls).toHaveLength(0);
  });

  test("should review through the proxy with the host in reviewer JWT mode", async () => {
    // Setup
    const ra = setup();
    await ra.bind(
      ResourceAuthMethodType.Kubernetes,
      kubernetesConfig({
        gatewayV2Id: "proxy-gateway-id",
        encryptedKubernetesCaCertificate: await ra.encrypt("ca-pem"),
        verifyTlsCertificate: false
      })
    );
    const { resolver, calls, executor } = recordingResolver();

    // Action
    await ra.service.verifyKubernetes({ ...kubernetesInput, proxyResolver: resolver });

    // Assert
    expect(calls).toEqual([
      {
        orgId: ORG_ID,
        gatewayV2Id: "proxy-gateway-id",
        gatewayPoolId: null,
        kubernetesHost: "k8s.example.com",
        caCertificate: "ca-pem",
        verifyTlsCertificate: false
      }
    ]);
    expect(ra.kubernetesClient.directExecutors).toHaveLength(0);
    expect(ra.kubernetesClient.reviews[0].executor).toBe(executor);
    expect(ra.kubernetesClient.reviews[0].isGatewayReviewer).toBe(false);
  });

  test("should let the proxying gateway review with no host in gateway mode", async () => {
    // Setup
    const ra = setup();
    await ra.bind(
      ResourceAuthMethodType.Kubernetes,
      kubernetesConfig({
        gatewayPoolId: "pool-id",
        kubernetesHost: null,
        tokenReviewMode: KubernetesTokenReviewMode.Gateway
      })
    );
    const { resolver, calls } = recordingResolver();

    // Action
    await ra.service.verifyKubernetes({ ...kubernetesInput, proxyResolver: resolver });

    // Assert
    expect(calls[0]).toMatchObject({ gatewayV2Id: null, gatewayPoolId: "pool-id", kubernetesHost: undefined });
    expect(ra.kubernetesClient.reviews[0]).toMatchObject({
      isGatewayReviewer: true,
      target: "the Kubernetes API server via the selected gateway"
    });
  });

  test("should refuse a service account outside the allowed namespaces", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Kubernetes, kubernetesConfig({ allowedNamespaces: "prod-*" }));

    // Action
    const err = await failureOf(ra.service.verifyKubernetes(kubernetesInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Access denied: Kubernetes namespace 'infra' is not allowed.");
    expect(err.details).toMatchObject({ reasonCode: "namespace_not_allowed", ...errorContext });
  });

  test("should refuse a token missing the required audience", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Kubernetes, kubernetesConfig({ allowedAudience: "infisical" }));

    // Action
    const err = await failureOf(ra.service.verifyKubernetes(kubernetesInput));

    // Assert
    expect(err.details).toMatchObject({ reasonCode: "audience_not_allowed" });
  });

  test("should refuse a resource bound to another method", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Gcp, gcpConfig());

    // Action
    const err = await failureOf(ra.service.verifyKubernetes(kubernetesInput));

    // Assert
    expect(err.message).toBe("Gateway is not configured for Kubernetes authentication");
    expect(err.details).toEqual({ reasonCode: "method_mismatch", resourceId: GATEWAY.id, orgId: ORG_ID });
  });

  test("should refuse a binding whose config row is missing", async () => {
    // Setup
    const ra = setup();
    await insertWithoutConfig(ra.resourceAuthBindingStore, ResourceAuthMethodType.Kubernetes);

    // Action
    const err = await failureOf(ra.service.verifyKubernetes(kubernetesInput));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.details).toEqual({ reasonCode: "config_missing", resourceId: GATEWAY.id, orgId: ORG_ID });
    expect(ra.kubernetesClient.reviews).toHaveLength(0);
  });

  test("should pass on the review's refusal", async () => {
    // Setup
    const ra = setup();
    await ra.bind(ResourceAuthMethodType.Kubernetes, kubernetesConfig());
    const refusal = new AuthenticationRefusedError({ message: "Kubernetes token review failed: expired" });
    ra.kubernetesClient.reviewFailure = refusal;

    // Action
    const err = await failureOf(ra.service.verifyKubernetes(kubernetesInput));

    // Assert
    expect(err).toBe(refusal);
  });
});

describe("ResourceLoginService.verifyEnrollmentToken", () => {
  const HOUR_MS = 3600 * 1000;

  const issue = async (
    ra: ReturnType<typeof setup>,
    bindingId: string,
    { resourceType = ResourceType.Gateway, issuedAt = new Date() } = {}
  ) => {
    const { token, plainToken } = EnrollmentToken.issue({ orgId: ORG_ID, bindingId, resourceType }, issuedAt);
    await ra.enrollmentTokenStore.insert(token);
    return { token, plainToken };
  };

  test("should return the resource the token enrolls without consuming it", async () => {
    // Setup
    const ra = setup();
    const binding = await ra.bind(ResourceAuthMethodType.Token, null);
    const { token, plainToken } = await issue(ra, binding.id);

    // Action
    const result = await ra.service.verifyEnrollmentToken({
      token: plainToken,
      expectedResourceType: ResourceType.Gateway
    });

    // Assert
    expect(result).toEqual({ resource: GATEWAY, enrollmentTokenId: token.id });
    expect(await ra.enrollmentTokenStore.findByHash(token.tokenHash)).not.toBeNull();
  });

  test("should look on the primary for a token the replica has not seen yet", async () => {
    // Setup
    const ra = setup();
    const binding = await ra.bind(ResourceAuthMethodType.Token, null);
    const { token, plainToken } = await issue(ra, binding.id);
    const findByHash = ra.enrollmentTokenStore.findByHash.bind(ra.enrollmentTokenStore);
    const reads: unknown[] = [];
    vi.spyOn(ra.enrollmentTokenStore as TEnrollmentTokenStore, "findByHash").mockImplementation(
      async (hash, options) => {
        reads.push(options?.readFrom);
        return options?.readFrom === ReadFrom.Primary ? findByHash(hash) : null;
      }
    );

    // Action
    const result = await ra.service.verifyEnrollmentToken({
      token: plainToken,
      expectedResourceType: ResourceType.Gateway
    });

    // Assert
    expect(result.enrollmentTokenId).toBe(token.id);
    expect(reads).toEqual([undefined, ReadFrom.Primary]);
  });

  test("should refuse a token that was never issued", async () => {
    // Setup
    const ra = setup();

    // Action
    const err = await failureOf(
      ra.service.verifyEnrollmentToken({ token: "gwe_unknown", expectedResourceType: ResourceType.Gateway })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe("Invalid enrollment token");
  });

  test("should refuse an expired token and delete it", async () => {
    // Setup
    const ra = setup();
    const binding = await ra.bind(ResourceAuthMethodType.Token, null);
    const { token, plainToken } = await issue(ra, binding.id, { issuedAt: new Date(Date.now() - 2 * HOUR_MS) });

    // Action
    const err = await failureOf(
      ra.service.verifyEnrollmentToken({ token: plainToken, expectedResourceType: ResourceType.Gateway })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe("Enrollment token has expired");
    expect(await ra.enrollmentTokenStore.findByHash(token.tokenHash)).toBeNull();
  });

  test("should still refuse an expired token when deleting it fails", async () => {
    // Setup
    const ra = setup();
    const binding = await ra.bind(ResourceAuthMethodType.Token, null);
    const { plainToken } = await issue(ra, binding.id, { issuedAt: new Date(Date.now() - 2 * HOUR_MS) });
    vi.spyOn(ra.enrollmentTokenStore, "deleteById").mockRejectedValue(new Error("connection lost"));

    // Action
    const err = await failureOf(
      ra.service.verifyEnrollmentToken({ token: plainToken, expectedResourceType: ResourceType.Gateway })
    );

    // Assert
    expect(err.message).toBe("Enrollment token has expired");
  });

  test("should refuse a token whose binding is gone", async () => {
    // Setup
    const ra = setup();
    const { plainToken } = await issue(ra, "0e6f9a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b");

    // Action
    const err = await failureOf(
      ra.service.verifyEnrollmentToken({ token: plainToken, expectedResourceType: ResourceType.Gateway })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe("Enrollment token is not linked to a resource");
  });

  test("should refuse a token issued for another resource type", async () => {
    // Setup
    const ra = setup();
    const proxy = { type: ResourceType.AgentVaultProxy, id: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d" };
    const binding = await ra.bind(ResourceAuthMethodType.Token, null, proxy);
    const { plainToken } = await issue(ra, binding.id, { resourceType: ResourceType.AgentVaultProxy });

    // Action
    const err = await failureOf(
      ra.service.verifyEnrollmentToken({ token: plainToken, expectedResourceType: ResourceType.Relay })
    );

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe("Enrollment token belongs to a agentVaultProxy, not a relay");
  });
});
