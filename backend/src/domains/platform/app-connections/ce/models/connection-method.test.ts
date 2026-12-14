import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "./app-connection-enums";
import { ConnectionMethod } from "./connection-method";
import { GatewayRoute } from "./gateway-route";
import { GitHubConnectionMethod } from "./providers/github/github-connection-enums";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";

const gatewayServiceAccount = ConnectionMethod.of(
  AppConnectionProvider.Kubernetes,
  KubernetesConnectionMethod.GatewayServiceAccount
);
const serviceAccountToken = ConnectionMethod.of(
  AppConnectionProvider.Kubernetes,
  KubernetesConnectionMethod.ServiceAccountToken
);
const awsAccessKey = ConnectionMethod.of(AppConnectionProvider.AWS, "access-key");

describe("ConnectionMethod", () => {
  test("only the Kubernetes Gateway Service Account method authenticates as its gateway", () => {
    expect(gatewayServiceAccount.authenticatesAsGateway).toBe(true);
    expect(serviceAccountToken.authenticatesAsGateway).toBe(false);
    expect(
      ConnectionMethod.of(AppConnectionProvider.SSH, KubernetesConnectionMethod.GatewayServiceAccount)
        .authenticatesAsGateway
    ).toBe(false);
  });

  test("only the Kubernetes Service Account Token method hands its credentials to the gateway", () => {
    expect(serviceAccountToken.handsCredentialsToGateway).toBe(true);
    expect(gatewayServiceAccount.handsCredentialsToGateway).toBe(false);
    expect(
      ConnectionMethod.of(AppConnectionProvider.SSH, KubernetesConnectionMethod.ServiceAccountToken)
        .handsCredentialsToGateway
    ).toBe(false);
  });

  test("every Kubernetes method requires a gateway, and other providers don't", () => {
    expect(gatewayServiceAccount.requiresGateway).toBe(true);
    expect(serviceAccountToken.requiresGateway).toBe(true);
    expect(awsAccessKey.requiresGateway).toBe(false);
  });

  test("only the GitHub App method uses a GitHub App", () => {
    expect(ConnectionMethod.of(AppConnectionProvider.GitHub, GitHubConnectionMethod.App).usesGitHubApp).toBe(true);
    expect(ConnectionMethod.of(AppConnectionProvider.GitHub, GitHubConnectionMethod.OAuth).usesGitHubApp).toBe(false);
    expect(ConnectionMethod.of(AppConnectionProvider.GitHubRadar, GitHubConnectionMethod.App).usesGitHubApp).toBe(
      false
    );
  });

  test("refuses a new connection without the gateway its method needs, and says why", () => {
    const direct = GatewayRoute.of({});

    expect(() => gatewayServiceAccount.assertRoutable(direct)).toThrow(
      new RuleViolationError({
        message:
          "Kubernetes Connections that use the Gateway Service Account method authenticate as their gateway. Set gatewayId or gatewayPoolId."
      })
    );
    expect(() => serviceAccountToken.assertRoutable(direct)).toThrow(
      "Kubernetes Connections need a gateway to reach the service they connect to"
    );
    expect(() => serviceAccountToken.assertRoutable(GatewayRoute.of({ gatewayPoolId: "pool-1" }))).not.toThrow();
    expect(() => awsAccessKey.assertRoutable(direct)).not.toThrow();
  });
});
