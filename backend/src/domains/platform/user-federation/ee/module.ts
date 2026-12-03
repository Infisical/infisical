import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";

import { OidcConfigStore } from "./data-access/oidc-config-store";
import { OidcService, TOidcService } from "./services/oidc/service";

export * from "./models/oidc-config";
export type { TOidcService } from "./services/oidc/service";

export type TUserFederationEeDeps = {
  db: TDbClient;
};

export class UserFederationEeModule {
  readonly oidcService: TOidcService;

  constructor({ db }: TUserFederationEeDeps) {
    this.oidcService = new OidcService(new OidcConfigStore(poolStoreConnection(db)));
  }
}
