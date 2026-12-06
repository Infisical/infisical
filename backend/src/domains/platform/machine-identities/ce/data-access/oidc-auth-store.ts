import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { OidcAuth, TOidcAuthRecord } from "../models/oidc-auth";
import { TOidcAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class OidcAuthStore extends AuthMethodStore<OidcAuth, TOidcAuthRecord> implements TOidcAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityOidcAuth,
      name: "IdentityOidcAuth",
      restore: (record) => OidcAuth.restore(record)
    });
  }
}
