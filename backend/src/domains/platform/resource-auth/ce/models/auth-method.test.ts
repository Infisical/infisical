import { GcpAuthType, KubernetesTokenReviewMode, LoginFailureReason, ResourceAuthMethodType } from "./auth-method";

describe("auth method enums", () => {
  test("should keep the frozen strings", () => {
    // Setup
    const methods = Object.values(ResourceAuthMethodType);

    // Action
    const values = [
      methods,
      Object.values(GcpAuthType),
      Object.values(KubernetesTokenReviewMode),
      LoginFailureReason.MethodMismatch,
      LoginFailureReason.GatewayProxyUnavailable,
      LoginFailureReason.ComputeEngineDetailsMissing
    ];

    // Assert
    expect(values).toEqual([
      ["aws", "gcp", "kubernetes", "token", "identity"],
      ["gce", "iam"],
      ["api", "gateway"],
      "method_mismatch",
      "gateway_proxy_unavailable",
      "compute_engine_details_missing"
    ]);
  });
});
