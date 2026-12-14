import { AppConnectionProvider } from "./app-connection-enums";
import { TAppConnection } from "./app-connection-types";
import { AzureAppConfigurationConnectionMethod } from "./providers/azure-app-configuration/azure-app-configuration-connection-enums";
import { AzureClientSecretsConnectionMethod } from "./providers/azure-client-secrets/azure-client-secrets-connection-enums";
import { AzureDevOpsConnectionMethod } from "./providers/azure-devops/azure-devops-enums";
import { AzureDnsConnectionMethod } from "./providers/azure-dns/azure-dns-connection-enums";
import { AzureEntraIdConnectionMethod } from "./providers/azure-entra-id/azure-entra-id-connection-enums";
import { AzureKeyVaultConnectionMethod } from "./providers/azure-key-vault/azure-key-vault-connection-enums";
import { GcpConnectionMethod } from "./providers/gcp/gcp-connection-enums";
import { TGcpConnectionFederatedCredential } from "./providers/gcp/gcp-connection-types";

// What an admin registers with Entra ID so it trusts tokens Infisical signs for the connection.
export type TAzureConnectionFederatedCredential = {
  issuerUrl: string | null;
  subjectIdentifier: string;
  audience: string;
};

type TAzureManagedIdentityConnection = Extract<
  TAppConnection,
  {
    method:
      | AzureKeyVaultConnectionMethod.ManagedIdentity
      | AzureAppConfigurationConnectionMethod.ManagedIdentity
      | AzureClientSecretsConnectionMethod.ManagedIdentity
      | AzureDevOpsConnectionMethod.ManagedIdentity
      | AzureDnsConnectionMethod.ManagedIdentity
      | AzureEntraIdConnectionMethod.ManagedIdentity;
  }
>;

type TAzureManagedIdentityConnectionWithFederatedCredential = TAzureManagedIdentityConnection & {
  credentials: { federatedCredential: TAzureConnectionFederatedCredential };
};

type TGcpWorkloadIdentityFederationConnection = Extract<
  TAppConnection,
  { app: AppConnectionProvider.GCP; method: GcpConnectionMethod.WorkloadIdentityFederation }
>;

/** A connection as it is returned to a user: a federated one carries the values to register with its provider. */
export type TAppConnectionWithFederatedCredential =
  | Exclude<TAppConnection, TAzureManagedIdentityConnection | TGcpWorkloadIdentityFederationConnection>
  | TAzureManagedIdentityConnectionWithFederatedCredential
  | (TGcpWorkloadIdentityFederationConnection & {
      credentials: { federatedCredential: TGcpConnectionFederatedCredential };
    });
