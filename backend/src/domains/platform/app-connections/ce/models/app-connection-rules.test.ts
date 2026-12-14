import { describe, expect, it } from "vitest";

import { AppConnectionProvider } from "./app-connection-enums";
import {
  isGatewayAuthenticatedConnectionMethod,
  requiresCredentialsOnGatewayChange,
  requiresGateway
} from "./app-connection-rules";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";

describe("isGatewayAuthenticatedConnectionMethod", () => {
  it("is true only for the Kubernetes Gateway Service Account method", () => {
    expect(
      isGatewayAuthenticatedConnectionMethod(
        AppConnectionProvider.Kubernetes,
        KubernetesConnectionMethod.GatewayServiceAccount
      )
    ).toBe(true);
    expect(
      isGatewayAuthenticatedConnectionMethod(
        AppConnectionProvider.Kubernetes,
        KubernetesConnectionMethod.ServiceAccountToken
      )
    ).toBe(false);
    expect(
      isGatewayAuthenticatedConnectionMethod(
        AppConnectionProvider.SSH,
        KubernetesConnectionMethod.GatewayServiceAccount
      )
    ).toBe(false);
  });
});

describe("requiresGateway", () => {
  it("is true for both Kubernetes methods and false for an app with neither rule", () => {
    expect(requiresGateway(AppConnectionProvider.Kubernetes, KubernetesConnectionMethod.GatewayServiceAccount)).toBe(
      true
    );
    expect(requiresGateway(AppConnectionProvider.Kubernetes, KubernetesConnectionMethod.ServiceAccountToken)).toBe(
      true
    );
    expect(requiresGateway(AppConnectionProvider.AWS, "access-key")).toBe(false);
  });
});

describe("requiresCredentialsOnGatewayChange", () => {
  it("is true only for the Kubernetes Service Account Token method", () => {
    expect(
      requiresCredentialsOnGatewayChange(
        AppConnectionProvider.Kubernetes,
        KubernetesConnectionMethod.ServiceAccountToken
      )
    ).toBe(true);
    expect(
      requiresCredentialsOnGatewayChange(
        AppConnectionProvider.Kubernetes,
        KubernetesConnectionMethod.GatewayServiceAccount
      )
    ).toBe(false);
    expect(
      requiresCredentialsOnGatewayChange(AppConnectionProvider.SSH, KubernetesConnectionMethod.ServiceAccountToken)
    ).toBe(false);
  });
});
