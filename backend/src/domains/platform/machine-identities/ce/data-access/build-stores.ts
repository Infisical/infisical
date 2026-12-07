import { TStoreConnection } from "@app/domains/lib/data-access";

import { TMachineIdentitiesStores } from "../services/dependencies";
import { AccessTokenStore } from "./access-token-store";
import { AliCloudAuthStore } from "./alicloud-auth-store";
import { AwsAuthStore } from "./aws-auth-store";
import { AzureAuthStore } from "./azure-auth-store";
import { ClientSecretStore } from "./client-secret-store";
import { GcpAuthStore } from "./gcp-auth-store";
import { IdentityStore } from "./identity-store";
import { JwtAuthStore } from "./jwt-auth-store";
import { KubernetesAuthStore } from "./kubernetes-auth-store";
import { LdapAuthStore } from "./ldap-auth-store";
import { OciAuthStore } from "./oci-auth-store";
import { OidcAuthStore } from "./oidc-auth-store";
import { RevocationStore } from "./revocation-store";
import { SpiffeAuthStore } from "./spiffe-auth-store";
import { TlsCertAuthStore } from "./tls-cert-auth-store";
import { TokenAuthStore } from "./token-auth-store";
import { UniversalAuthStore } from "./universal-auth-store";

export const buildStores = (connection: TStoreConnection): Omit<TMachineIdentitiesStores, "locks"> => ({
  identityStore: new IdentityStore(connection),
  accessTokenStore: new AccessTokenStore(connection),
  revocationStore: new RevocationStore(connection),
  universalAuthStore: new UniversalAuthStore(connection),
  clientSecretStore: new ClientSecretStore(connection),
  tokenAuthStore: new TokenAuthStore(connection),
  awsAuthStore: new AwsAuthStore(connection),
  gcpAuthStore: new GcpAuthStore(connection),
  azureAuthStore: new AzureAuthStore(connection),
  aliCloudAuthStore: new AliCloudAuthStore(connection),
  ociAuthStore: new OciAuthStore(connection),
  jwtAuthStore: new JwtAuthStore(connection),
  oidcAuthStore: new OidcAuthStore(connection),
  spiffeAuthStore: new SpiffeAuthStore(connection),
  kubernetesAuthStore: new KubernetesAuthStore(connection),
  tlsCertAuthStore: new TlsCertAuthStore(connection),
  ldapAuthStore: new LdapAuthStore(connection)
});
