import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "./app-connection-enums";
import { ConnectionMethod } from "./connection-method";
import { AppConnectionCredentialRotationStrategy } from "./credential-rotation/app-connection-credential-rotation-enums";
import { GatewayRoute } from "./gateway-route";
import { AzureKeyVaultConnectionMethod } from "./providers/azure-key-vault/azure-key-vault-connection-enums";
import { GitHubConnectionMethod } from "./providers/github/github-connection-enums";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";
import { LdapConnectionMethod } from "./providers/ldap/ldap-connection-enums";
import { RailwayConnectionMethod } from "./providers/railway/railway-connection-constants";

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

  test("reads the GitHub App only from GitHub App connections", () => {
    const gitHubApp = ConnectionMethod.of(AppConnectionProvider.GitHub, GitHubConnectionMethod.App);
    expect(gitHubApp.gitHubAppIdIn({ gitHubAppId: "app-1" })).toBe("app-1");
    expect(gitHubApp.gitHubAppIdIn({ gitHubAppId: null })).toBeNull();
    expect(gitHubApp.gitHubAppIdIn({})).toBeUndefined();
    expect(
      ConnectionMethod.of(AppConnectionProvider.GitHub, GitHubConnectionMethod.OAuth).gitHubAppIdIn({
        gitHubAppId: "app-1"
      })
    ).toBeUndefined();
  });

  test("only client secret and simple bind methods can rotate their credentials", () => {
    expect(
      ConnectionMethod.of(AppConnectionProvider.AzureKeyVault, AzureKeyVaultConnectionMethod.ClientSecret)
        .rotationStrategy
    ).toBe(AppConnectionCredentialRotationStrategy.AzureClientSecret);
    expect(ConnectionMethod.of(AppConnectionProvider.LDAP, LdapConnectionMethod.SimpleBind).rotationStrategy).toBe(
      AppConnectionCredentialRotationStrategy.LdapPassword
    );
    expect(
      ConnectionMethod.of(AppConnectionProvider.AzureKeyVault, AzureKeyVaultConnectionMethod.OAuth).rotationStrategy
    ).toBeUndefined();
    expect(
      ConnectionMethod.of(AppConnectionProvider.GitHub, LdapConnectionMethod.SimpleBind).rotationStrategy
    ).toBeUndefined();
  });

  test("keeps Stripe and Linear connections on the account they were created for", () => {
    const stripe = ConnectionMethod.of(AppConnectionProvider.Stripe, "oauth");
    expect(stripe.isBoundToExternalAccount).toBe(true);
    expect(() => stripe.assertSameExternalAccount({ accountId: "acct_1" }, { accountId: "acct_1" })).not.toThrow();
    expect(() => stripe.assertSameExternalAccount({}, { accountId: "acct_2" })).not.toThrow();
    expect(() => stripe.assertSameExternalAccount({ accountId: "acct_1" }, { accountId: "acct_2" })).toThrow(
      new RuleViolationError({
        message:
          "This connection is bound to Stripe account acct_1, but the app was authorized on account acct_2. Reconnect using the same account, or create a new connection for acct_2."
      })
    );

    const linear = ConnectionMethod.of(AppConnectionProvider.Linear, "api-key");
    expect(() =>
      linear.assertSameExternalAccount(
        { workspaceId: "w1", workspaceUrlKey: "acme" },
        { workspaceId: "w2", workspaceUrlKey: "other" }
      )
    ).toThrow(
      "This connection is for the Linear workspace acme, but the new API key belongs to other. Use a key from the same workspace, or create a new connection for the other one."
    );
    expect(() => linear.assertSameExternalAccount({ workspaceId: "w1" }, { workspaceId: "w2" })).toThrow(
      "This connection is for the Linear workspace w1, but the new API key belongs to another workspace."
    );

    expect(awsAccessKey.isBoundToExternalAccount).toBe(false);
    expect(() => awsAccessKey.assertSameExternalAccount({ accountId: "a" }, { accountId: "b" })).not.toThrow();
  });

  test("names every Railway method, so updating a Railway connection does not throw", () => {
    expect(
      Object.values(RailwayConnectionMethod).map(
        (method) => ConnectionMethod.of(AppConnectionProvider.Railway, method).methodName
      )
    ).toEqual(["Account Token", "Project Token", "Team Token"]);
  });
});
