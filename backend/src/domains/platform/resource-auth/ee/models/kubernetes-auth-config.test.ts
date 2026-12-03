import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";

import { KubernetesTokenReviewMode } from "../../ce/models/auth-method";
import { KubernetesAuthConfig, TKubernetesAuthConfigRecord } from "./kubernetes-auth-config";

const context = { resourceId: "gw-1", orgId: "org-1" };

const build = (overrides: Partial<TKubernetesAuthConfigRecord> = {}) =>
  KubernetesAuthConfig.create({
    kubernetesHost: "https://cluster.example.com",
    tokenReviewMode: KubernetesTokenReviewMode.Api,
    gatewayV2Id: null,
    gatewayPoolId: null,
    allowedNamespaces: "",
    allowedNames: "",
    allowedAudience: "",
    verifyTlsCertificate: true,
    encryptedKubernetesCaCertificate: null,
    encryptedKubernetesTokenReviewerJwt: null,
    ...overrides
  });

const refusal = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    return error as AuthenticationRefusedError;
  }
  throw new Error("expected a refusal");
};

const sa = { namespace: "infra", serviceAccountName: "gateway", audiences: ["infisical"] };

describe("KubernetesAuthConfig.create", () => {
  test("should refuse an unknown review mode", () => {
    // Setup
    const tokenReviewMode = "sidecar" as KubernetesTokenReviewMode;

    // Action
    const err = refusal(() => build({ tokenReviewMode }));

    // Assert
    expect(err).toBeInstanceOf(RuleViolationError);
    expect(err.message).toBe('Unknown Kubernetes token review mode "sidecar"');
  });
});

describe("KubernetesAuthConfig getters", () => {
  test("should report proxying, gateway review and a stored reviewer token", () => {
    // Setup
    const plain = build();
    const proxied = build({
      gatewayPoolId: "pool-1",
      tokenReviewMode: KubernetesTokenReviewMode.Gateway,
      encryptedKubernetesTokenReviewerJwt: Buffer.from("x")
    });

    // Action
    const flags = [plain, proxied].map((config) => [
      config.isProxied,
      config.isGatewayReviewer,
      config.hasTokenReviewerJwt
    ]);

    // Assert
    expect(flags).toEqual([
      [false, false, false],
      [true, true, true]
    ]);
  });
});

describe("KubernetesAuthConfig.assertServiceAccountAllowed", () => {
  test("should allow exact and wildcard matches", () => {
    // Setup
    const config = build({ allowedNamespaces: "other, in*", allowedNames: "gate*", allowedAudience: "infisical" });

    // Action
    const act = () => config.assertServiceAccountAllowed(sa, context);

    // Assert
    expect(act).not.toThrow();
  });

  test("should refuse a config with no namespace or name allowlist", () => {
    // Setup
    const config = build({ allowedAudience: "infisical" });

    // Action
    const error = refusal(() => config.assertServiceAccountAllowed(sa, context));

    // Assert
    expect(error).toBeInstanceOf(AuthenticationRefusedError);
    expect(error.message).toBe("Access denied: Kubernetes auth method has no allowlist configured.");
    expect(error.details).toEqual({ reasonCode: "no_allowlist_configured", ...context });
  });

  test("should refuse a namespace that is not allowed", () => {
    // Setup
    const config = build({ allowedNamespaces: "prod-*" });

    // Action
    const error = refusal(() => config.assertServiceAccountAllowed(sa, context));

    // Assert
    expect(error.message).toBe("Access denied: Kubernetes namespace 'infra' is not allowed.");
    expect(error.details).toEqual({
      reasonCode: "namespace_not_allowed",
      namespace: "infra",
      serviceAccountName: "gateway",
      ...context
    });
  });

  test("should refuse a service account name that is not allowed", () => {
    // Setup
    const config = build({ allowedNames: "runner" });

    // Action
    const error = refusal(() => config.assertServiceAccountAllowed(sa, context));

    // Assert
    expect(error.message).toBe("Access denied: Kubernetes service account 'gateway' is not allowed.");
    expect(error.details).toMatchObject({ reasonCode: "name_not_allowed" });
  });

  test("should refuse a token without the required audience", () => {
    // Setup
    const config = build({ allowedNames: "gateway", allowedAudience: "vault" });

    // Action
    const error = refusal(() => config.assertServiceAccountAllowed(sa, context));

    // Assert
    expect(error.message).toBe(
      "Access denied: the service account token does not carry the required audience 'vault'."
    );
    expect(error.details).toMatchObject({ reasonCode: "audience_not_allowed" });
  });
});

describe("KubernetesAuthConfig.destinationChangedFrom", () => {
  const same = {
    tokenReviewMode: KubernetesTokenReviewMode.Api,
    kubernetesHost: "https://cluster.example.com",
    gatewayV2Id: null,
    gatewayPoolId: null,
    verifyTlsCertificate: true
  };

  test("should be unchanged when nothing that decides the destination moved", () => {
    // Setup
    const stored = build();

    // Action
    const changed = [
      stored.destinationChangedFrom(same, undefined),
      stored.destinationChangedFrom({ ...same, caCertificate: "" }, undefined),
      build({ encryptedKubernetesCaCertificate: Buffer.from("ca") }).destinationChangedFrom(
        { ...same, caCertificate: "ca" },
        "ca"
      )
    ];

    // Assert
    expect(changed).toEqual([false, false, false]);
  });

  test("should treat an omitted review mode as api", () => {
    // Setup
    const stored = build();

    // Action
    const changed = stored.destinationChangedFrom({ ...same, tokenReviewMode: undefined }, undefined);

    // Assert
    expect(changed).toBe(false);
  });

  test.each([
    ["review mode", { tokenReviewMode: KubernetesTokenReviewMode.Gateway }],
    ["host", { kubernetesHost: "https://other.example.com" }],
    ["gateway", { gatewayV2Id: "gw-1" }],
    ["gateway pool", { gatewayPoolId: "pool-1" }],
    ["TLS verification", { verifyTlsCertificate: false }],
    ["CA certificate", { caCertificate: "new-ca" }]
  ])("should be changed when the %s moves", (_name, patch) => {
    // Setup
    const stored = build();

    // Action
    const changed = stored.destinationChangedFrom({ ...same, ...patch }, undefined);

    // Assert
    expect(changed).toBe(true);
  });
});
