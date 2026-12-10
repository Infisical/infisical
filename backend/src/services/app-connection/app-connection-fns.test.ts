import { describe, expect, it } from "vitest";

import { AppConnection } from "./app-connection-enums";
import {
  isGatewayAuthenticatedConnectionMethod,
  isGatewayRouteDifferent,
  requiresCredentialsOnGatewayChange,
  requiresGateway
} from "./app-connection-fns";
import { KubernetesConnectionMethod } from "./kubernetes";

describe("isGatewayAuthenticatedConnectionMethod", () => {
  it("is true only for the Kubernetes Gateway Service Account method", () => {
    expect(
      isGatewayAuthenticatedConnectionMethod(AppConnection.Kubernetes, KubernetesConnectionMethod.GatewayServiceAccount)
    ).toBe(true);
    expect(
      isGatewayAuthenticatedConnectionMethod(AppConnection.Kubernetes, KubernetesConnectionMethod.ServiceAccountToken)
    ).toBe(false);
    expect(
      isGatewayAuthenticatedConnectionMethod(AppConnection.SSH, KubernetesConnectionMethod.GatewayServiceAccount)
    ).toBe(false);
  });
});

describe("requiresGateway", () => {
  it("is true for both Kubernetes methods and false for an app with neither rule", () => {
    expect(requiresGateway(AppConnection.Kubernetes, KubernetesConnectionMethod.GatewayServiceAccount)).toBe(true);
    expect(requiresGateway(AppConnection.Kubernetes, KubernetesConnectionMethod.ServiceAccountToken)).toBe(true);
    expect(requiresGateway(AppConnection.AWS, "access-key")).toBe(false);
  });
});

describe("requiresCredentialsOnGatewayChange", () => {
  it("is true only for the Kubernetes Service Account Token method", () => {
    expect(
      requiresCredentialsOnGatewayChange(AppConnection.Kubernetes, KubernetesConnectionMethod.ServiceAccountToken)
    ).toBe(true);
    expect(
      requiresCredentialsOnGatewayChange(AppConnection.Kubernetes, KubernetesConnectionMethod.GatewayServiceAccount)
    ).toBe(false);
    expect(requiresCredentialsOnGatewayChange(AppConnection.SSH, KubernetesConnectionMethod.ServiceAccountToken)).toBe(
      false
    );
  });
});

describe("isGatewayRouteDifferent", () => {
  it("treats a missing gateway and a null one as the same route", () => {
    expect(isGatewayRouteDifferent({ gatewayId: "gw-1" }, { gatewayId: "gw-1", gatewayPoolId: null })).toBe(false);
    expect(isGatewayRouteDifferent({}, { gatewayId: null, gatewayPoolId: undefined })).toBe(false);
  });

  it("notices a move to another gateway or to a pool", () => {
    expect(isGatewayRouteDifferent({ gatewayId: "gw-1" }, { gatewayId: "gw-2" })).toBe(true);
    expect(isGatewayRouteDifferent({ gatewayId: "gw-1" }, { gatewayPoolId: "pool-1" })).toBe(true);
  });
});
