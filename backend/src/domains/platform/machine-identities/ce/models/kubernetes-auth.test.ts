import { AccessTokenPolicy } from "./access-token-policy";
import {
  isPinnedToRetiredGateway,
  KUBERNETES_CONNECTION_MESSAGES,
  KubernetesAuth,
  KubernetesTokenReviewMode,
  TKubernetesAuthSettings,
  validateKubernetesConnectionFields
} from "./kubernetes-auth";

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const configWith = (settings: Partial<TKubernetesAuthSettings> = {}) =>
  KubernetesAuth.create({
    identityId: "identity-1",
    policy: POLICY,
    kubernetesHost: "https://k8s.example.com",
    tokenReviewMode: KubernetesTokenReviewMode.Api,
    allowedNamespaces: "",
    allowedNames: "",
    allowedAudience: "",
    verifyTlsCertificate: false,
    isTokenReviewerJwtTemplateSourced: false,
    ...settings
  });

describe("KubernetesAuth.findReviewRefusal", () => {
  test("should allow any service account when nothing is restricted", () => {
    // Setup
    const config = configWith();

    // Action
    const refused = config.findReviewRefusal({ namespace: "ns", name: "sa", audiences: [] });

    // Assert
    expect(refused).toBeNull();
  });

  test("should match namespaces and names exactly or by glob", () => {
    // Setup
    const config = configWith({ allowedNamespaces: "default, team-*", allowedNames: "api, worker-?" });

    // Action
    const allowed = config.findReviewRefusal({ namespace: "team-a", name: "worker-1", audiences: [] });
    const exact = config.findReviewRefusal({ namespace: "default", name: "api", audiences: [] });

    // Assert
    expect(allowed).toBeNull();
    expect(exact).toBeNull();
  });

  test("should refuse the namespace before the name, then the audience", () => {
    // Setup
    const config = configWith({ allowedNamespaces: "default", allowedNames: "api", allowedAudience: "infisical" });

    // Action
    const namespace = config.findReviewRefusal({ namespace: "other", name: "other", audiences: [] });
    const name = config.findReviewRefusal({ namespace: "default", name: "other", audiences: [] });
    const audience = config.findReviewRefusal({ namespace: "default", name: "api", audiences: ["vault"] });

    // Assert
    expect(namespace).toEqual({
      message: "Access denied: K8s namespace not allowed.",
      reasonCode: "namespace_not_allowed"
    });
    expect(name).toEqual({ message: "Access denied: K8s name not allowed.", reasonCode: "name_not_allowed" });
    expect(audience).toEqual({
      message: "Access denied: K8s audience not allowed.",
      reasonCode: "audience_not_allowed"
    });
  });
});

describe("KubernetesAuth.apiServerTarget", () => {
  test("should drop the scheme and split the port", () => {
    // Setup
    const config = configWith({ kubernetesHost: "https://10.0.0.1:6443" });

    // Action
    const target = config.apiServerTarget();

    // Assert
    expect(target).toEqual({ host: "10.0.0.1", port: 6443 });
  });

  test("should leave the port out when the host names none, and answer null without a host", () => {
    // Setup
    const withoutPort = configWith({ kubernetesHost: "k8s.example.com" });
    const withoutHost = configWith({ kubernetesHost: null });

    // Action
    const target = withoutPort.apiServerTarget();
    const none = withoutHost.apiServerTarget();

    // Assert
    expect(target).toEqual({ host: "k8s.example.com", port: undefined });
    expect(none).toBeNull();
  });
});

describe("KubernetesAuth.update", () => {
  test("should keep a setting left out and clear one set to null", () => {
    // Setup
    const config = configWith({ gatewayV2Id: "gateway-1", allowedNames: "api" });

    // Action
    config.update({ gatewayV2Id: null, allowedNames: undefined }, POLICY);

    // Assert
    expect(config.toJSON()).toMatchObject({ gatewayV2Id: null, allowedNames: "api" });
  });
});

describe("isPinnedToRetiredGateway", () => {
  test("should hold only for a retired gateway with no current gateway or pool", () => {
    // Setup
    const retired = { gatewayId: "v1", gatewayV2Id: null, gatewayPoolId: null };

    // Action
    const pinned = isPinnedToRetiredGateway(retired);
    const repointed = isPinnedToRetiredGateway({ ...retired, gatewayV2Id: "v2" });
    const pooled = isPinnedToRetiredGateway({ ...retired, gatewayPoolId: "pool" });

    // Assert
    expect(pinned).toBe(true);
    expect(repointed).toBe(false);
    expect(pooled).toBe(false);
  });
});

describe("validateKubernetesConnectionFields", () => {
  test("should require a host in API mode and a gateway in gateway mode", () => {
    // Setup
    const api = { tokenReviewMode: KubernetesTokenReviewMode.Api };
    const gateway = { tokenReviewMode: KubernetesTokenReviewMode.Gateway };

    // Action
    const apiIssues = validateKubernetesConnectionFields(api);
    const gatewayIssues = validateKubernetesConnectionFields(gateway);

    // Assert
    expect(apiIssues).toEqual([{ path: "kubernetesHost", message: KUBERNETES_CONNECTION_MESSAGES.HOST_REQUIRED }]);
    expect(gatewayIssues).toEqual([{ path: "gatewayId", message: KUBERNETES_CONNECTION_MESSAGES.GATEWAY_REQUIRED }]);
  });

  test("should refuse both a gateway and a pool, and a CA that disagrees with TLS verification", () => {
    // Setup
    const fields = { kubernetesHost: "https://k8s", gatewayId: "gw", gatewayPoolId: "pool" };

    // Action
    const conflict = validateKubernetesConnectionFields(fields);
    const noCa = validateKubernetesConnectionFields({ kubernetesHost: "https://k8s", verifyTlsCertificate: true });
    const disabled = validateKubernetesConnectionFields({
      kubernetesHost: "https://k8s",
      verifyTlsCertificate: false,
      caCert: "pem"
    });

    // Assert
    expect(conflict.map((issue) => issue.path)).toEqual(["gatewayPoolId"]);
    expect(noCa.map((issue) => issue.message)).toEqual([KUBERNETES_CONNECTION_MESSAGES.CA_CERT_REQUIRED]);
    expect(disabled.map((issue) => issue.message)).toEqual([KUBERNETES_CONNECTION_MESSAGES.TLS_VERIFICATION_CONFLICT]);
  });
});
