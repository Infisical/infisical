import { RuleViolationError } from "@app/domains/lib/errors";

import { GcpAuthType, KubernetesTokenReviewMode, ResourceAuthMethodType } from "../../ce/models/auth-method";
import { ResourceType } from "../../ce/models/resource-ref";
import { AwsAuthConfig } from "./aws-auth-config";
import { GcpAuthConfig } from "./gcp-auth-config";
import { KubernetesAuthConfig } from "./kubernetes-auth-config";
import { ResourceAuthBinding } from "./resource-auth-binding";

const resource = { type: ResourceType.Gateway, id: "gw-1" };
const aws = () => AwsAuthConfig.create({ allowedAccountIds: "123456789012", allowedPrincipalArns: "" });
const gcp = () =>
  GcpAuthConfig.create({
    type: GcpAuthType.Iam,
    allowedServiceAccounts: "sa@p.iam.gserviceaccount.com",
    allowedProjects: "",
    allowedZones: ""
  });
const k8s = () =>
  KubernetesAuthConfig.create({
    kubernetesHost: "https://c.example.com",
    tokenReviewMode: KubernetesTokenReviewMode.Api,
    gatewayV2Id: null,
    gatewayPoolId: null,
    allowedNamespaces: "infra",
    allowedNames: "",
    allowedAudience: "",
    verifyTlsCertificate: true,
    encryptedKubernetesCaCertificate: null,
    encryptedKubernetesTokenReviewerJwt: null
  });

describe("ResourceAuthBinding.create", () => {
  test("should build a binding for each method with its typed config", () => {
    // Setup
    const config = aws();

    // Action
    const awsBinding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Aws, config });
    const gcpBinding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Gcp, config: gcp() });
    const k8sBinding = ResourceAuthBinding.create({
      resource,
      method: ResourceAuthMethodType.Kubernetes,
      config: k8s()
    });
    const tokenBinding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Token, config: null });

    // Assert
    expect(awsBinding.id).toEqual(expect.any(String));
    expect(awsBinding.awsConfig).toBe(config);
    expect(awsBinding.gcpConfig).toBeNull();
    expect(gcpBinding.gcpConfig).not.toBeNull();
    expect(k8sBinding.kubernetesConfig).not.toBeNull();
    expect(tokenBinding.config).toBeNull();
    expect(tokenBinding.awsConfig).toBeNull();
  });

  test.each([
    ["a mismatched config", ResourceAuthMethodType.Aws, "gcp"],
    ["no config for aws", ResourceAuthMethodType.Aws, "none"],
    ["a config for token", ResourceAuthMethodType.Token, "aws"]
  ] as const)("should refuse %s", (_name, method, given) => {
    // Setup
    const config = { gcp: gcp(), none: null, aws: aws() }[given];

    // Action
    const act = () => ResourceAuthBinding.create({ resource, method, config });

    // Assert
    expect(act).toThrow(RuleViolationError);
    expect(act).toThrow(`The ${method} auth method does not match the config provided`);
  });
});

describe("ResourceAuthBinding.changeMethod", () => {
  test("should replace the method and config in place", () => {
    // Setup
    const binding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Aws, config: aws() });
    const later = new Date(binding.updatedAt.getTime() + 1000);

    // Action
    binding.changeMethod(ResourceAuthMethodType.Token, null, later);

    // Assert
    expect(binding.method).toBe(ResourceAuthMethodType.Token);
    expect(binding.config).toBeNull();
    expect(binding.updatedAt).toEqual(later);
  });

  test("should refuse a config that does not match the new method and keep the old one", () => {
    // Setup
    const binding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Aws, config: aws() });

    // Action
    const act = () => binding.changeMethod(ResourceAuthMethodType.Kubernetes, aws());

    // Assert
    expect(act).toThrow(RuleViolationError);
    expect(binding.method).toBe(ResourceAuthMethodType.Aws);
  });
});

describe("ResourceAuthBinding.restore", () => {
  test("should round trip through toJSON", () => {
    // Setup
    const binding = ResourceAuthBinding.create({ resource, method: ResourceAuthMethodType.Gcp, config: gcp() });

    // Action
    const restored = ResourceAuthBinding.restore({
      id: binding.id,
      resource: binding.resource,
      method: binding.method,
      config: binding.config,
      createdAt: binding.createdAt,
      updatedAt: binding.updatedAt
    });

    // Assert
    expect(restored.toJSON()).toEqual(binding.toJSON());
    expect(binding.toJSON().config).toMatchObject({ type: "iam" });
  });
});
