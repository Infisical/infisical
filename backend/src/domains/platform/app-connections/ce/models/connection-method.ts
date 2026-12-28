import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "./app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "./app-connection-maps";
import { getAppConnectionMethodName } from "./app-connection-method-names";
import { TAppConnection } from "./app-connection-types";
import { AppConnectionCredentialRotationStrategy } from "./credential-rotation/app-connection-credential-rotation-enums";
import { GatewayRoute } from "./gateway-route";
import { AzureAppConfigurationConnectionMethod } from "./providers/azure-app-configuration/azure-app-configuration-connection-enums";
import { AzureClientSecretsConnectionMethod } from "./providers/azure-client-secrets/azure-client-secrets-connection-enums";
import { AzureDevOpsConnectionMethod } from "./providers/azure-devops/azure-devops-enums";
import { AzureDnsConnectionMethod } from "./providers/azure-dns/azure-dns-connection-enums";
import { AzureEntraIdConnectionMethod } from "./providers/azure-entra-id/azure-entra-id-connection-enums";
import { AzureKeyVaultConnectionMethod } from "./providers/azure-key-vault/azure-key-vault-connection-enums";
import { GitHubConnectionMethod } from "./providers/github/github-connection-enums";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";
import { LdapConnectionMethod } from "./providers/ldap/ldap-connection-enums";

type TCredentials = Record<string, unknown>;

type TMethodTraits = {
  // Stores no credentials of its own.
  authenticatesAsGateway?: true;
  // The stored creds go to the gateway itself, so moving to another gateway means re-entering them.
  handsCredentialsToGateway?: true;
  usesGitHubApp?: true;
  rotationStrategy?: AppConnectionCredentialRotationStrategy;
};

type TProviderTraits = {
  requiresGateway?: true;
  // Returns why `updated` can't replace `existing`, for connections tied to the account they were created for.
  accountMismatch?: (existing: TCredentials, updated: TCredentials) => string | undefined;
  methods?: Partial<Record<string, TMethodTraits>>;
};

const azureClientSecretRotation = (clientSecretMethod: string) => ({
  methods: {
    [clientSecretMethod]: { rotationStrategy: AppConnectionCredentialRotationStrategy.AzureClientSecret }
  }
});

/** Every rule that depends on a provider or method lives here. Anything left out has none. */
const PROVIDER_TRAITS: Partial<Record<AppConnectionProvider, TProviderTraits>> = {
  [AppConnectionProvider.Kubernetes]: {
    // Every Kubernetes connection needs one: cert discovery is the only user and it scans from the gateway. Relax
    // this for Service Account Token once something calls the cluster from Infisical directly.
    requiresGateway: true,
    methods: {
      [KubernetesConnectionMethod.GatewayServiceAccount]: { authenticatesAsGateway: true },
      [KubernetesConnectionMethod.ServiceAccountToken]: { handsCredentialsToGateway: true }
    }
  },
  [AppConnectionProvider.GitHub]: { methods: { [GitHubConnectionMethod.App]: { usesGitHubApp: true } } },
  [AppConnectionProvider.AzureKeyVault]: azureClientSecretRotation(AzureKeyVaultConnectionMethod.ClientSecret),
  [AppConnectionProvider.AzureClientSecrets]: azureClientSecretRotation(
    AzureClientSecretsConnectionMethod.ClientSecret
  ),
  [AppConnectionProvider.AzureAppConfiguration]: azureClientSecretRotation(
    AzureAppConfigurationConnectionMethod.ClientSecret
  ),
  [AppConnectionProvider.AzureDevOps]: azureClientSecretRotation(AzureDevOpsConnectionMethod.ClientSecret),
  [AppConnectionProvider.AzureDNS]: azureClientSecretRotation(AzureDnsConnectionMethod.ClientSecret),
  [AppConnectionProvider.AzureEntraId]: azureClientSecretRotation(AzureEntraIdConnectionMethod.ClientSecret),
  [AppConnectionProvider.LDAP]: {
    methods: {
      [LdapConnectionMethod.SimpleBind]: { rotationStrategy: AppConnectionCredentialRotationStrategy.LdapPassword }
    }
  },
  [AppConnectionProvider.Stripe]: {
    // Switching accounts would strand rotated keys: Stripe 404s a delete for an unknown key, rotation reads that as
    // already retired, and the old account's keys stay live with no way to revoke them.
    accountMismatch: (existing, updated) => {
      if (!existing.accountId || updated.accountId === existing.accountId) return undefined;
      return `This connection is bound to Stripe account ${existing.accountId as string}, but the app was authorized on account ${updated.accountId as string}. Reconnect using the same account, or create a new connection for ${updated.accountId as string}.`;
    }
  },
  [AppConnectionProvider.Linear]: {
    // Rules store this workspace's team keys and statuses, so another workspace's key would silently stop matching.
    accountMismatch: (existing, updated) => {
      if (!existing.workspaceId || updated.workspaceId === existing.workspaceId) return undefined;
      return `This connection is for the Linear workspace ${(existing.workspaceUrlKey ?? existing.workspaceId) as string}, but the new API key belongs to ${(updated.workspaceUrlKey as string | undefined) ?? "another workspace"}. Use a key from the same workspace, or create a new connection for the other one.`;
    }
  }
};

/** What a provider and auth method together require of a connection. */
export class ConnectionMethod {
  private constructor(
    readonly provider: AppConnectionProvider,
    readonly method: string
  ) {}

  static of(provider: AppConnectionProvider, method: string) {
    return new ConnectionMethod(provider, method);
  }

  private get providerTraits(): TProviderTraits {
    return PROVIDER_TRAITS[this.provider] ?? {};
  }

  private get methodTraits(): TMethodTraits {
    return this.providerTraits.methods?.[this.method] ?? {};
  }

  get authenticatesAsGateway() {
    return Boolean(this.methodTraits.authenticatesAsGateway);
  }

  get handsCredentialsToGateway() {
    return Boolean(this.methodTraits.handsCredentialsToGateway);
  }

  get requiresGateway() {
    return this.authenticatesAsGateway || Boolean(this.providerTraits.requiresGateway);
  }

  get usesGitHubApp() {
    return Boolean(this.methodTraits.usesGitHubApp);
  }

  /** Undefined when this method can't rotate its credentials. */
  get rotationStrategy() {
    return this.methodTraits.rotationStrategy;
  }

  /** Whether `assertSameExternalAccount` needs the stored credentials. */
  get isBoundToExternalAccount() {
    return Boolean(this.providerTraits.accountMismatch);
  }

  get providerName() {
    return APP_CONNECTION_NAME_MAP[this.provider];
  }

  get methodName() {
    return getAppConnectionMethodName(this.method as TAppConnection["method"]);
  }

  /** The GitHub App the credentials pick. Undefined when none was picked or the method uses no GitHub App. */
  gitHubAppIdIn(credentials: unknown): string | null | undefined {
    if (!this.usesGitHubApp) return undefined;
    return (credentials as { gitHubAppId?: string | null }).gitHubAppId;
  }

  /** For a connection being created: refuses one without the gateway its method needs. */
  assertRoutable(route: GatewayRoute) {
    if (!this.requiresGateway || !route.isDirect) return;
    throw new RuleViolationError({
      message: this.authenticatesAsGateway
        ? `${this.providerName} Connections that use the ${this.methodName} method authenticate as their gateway. Set gatewayId or gatewayPoolId.`
        : `${this.providerName} Connections need a gateway to reach the service they connect to. Set gatewayId or gatewayPoolId to a gateway that can reach it.`
    });
  }

  /** Some connections are tied to the account they were created for, and new creds have to stay in it. */
  assertSameExternalAccount(existing: unknown, updated: unknown) {
    const mismatch = this.providerTraits.accountMismatch?.(existing as TCredentials, updated as TCredentials);
    if (mismatch) throw new RuleViolationError({ message: mismatch });
  }
}
