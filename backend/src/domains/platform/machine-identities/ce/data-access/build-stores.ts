import { TStoreConnection } from "@app/domains/lib/data-access";

import { TMachineIdentitiesStores } from "../services/dependencies";
import { AccessTokenStore } from "./access-token-store";
import { AwsAuthStore } from "./aws-auth-store";
import { ClientSecretStore } from "./client-secret-store";
import { IdentityStore } from "./identity-store";
import { RevocationStore } from "./revocation-store";
import { TokenAuthStore } from "./token-auth-store";
import { UniversalAuthStore } from "./universal-auth-store";

export const buildStores = (connection: TStoreConnection): Omit<TMachineIdentitiesStores, "locks"> => ({
  identityStore: new IdentityStore(connection),
  accessTokenStore: new AccessTokenStore(connection),
  revocationStore: new RevocationStore(connection),
  universalAuthStore: new UniversalAuthStore(connection),
  clientSecretStore: new ClientSecretStore(connection),
  tokenAuthStore: new TokenAuthStore(connection),
  awsAuthStore: new AwsAuthStore(connection)
});
