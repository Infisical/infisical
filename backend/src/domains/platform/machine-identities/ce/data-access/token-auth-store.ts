import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { TokenAuth, TTokenAuthRecord } from "../models/token-auth";
import { TTokenAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class TokenAuthStore extends AuthMethodStore<TokenAuth, TTokenAuthRecord> implements TTokenAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityTokenAuth,
      name: "IdentityTokenAuth",
      restore: (record) => TokenAuth.restore(record)
    });
  }
}
