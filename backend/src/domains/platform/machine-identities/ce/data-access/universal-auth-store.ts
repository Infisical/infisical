import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TUniversalAuthRecord, UniversalAuth } from "../models/universal-auth";
import { TUniversalAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";
import { WITH_VERSION } from "./row-version";

export class UniversalAuthStore
  extends AuthMethodStore<UniversalAuth, TUniversalAuthRecord>
  implements TUniversalAuthStore
{
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityUniversalAuth,
      name: "IdentityUniversalAuth",
      restore: (record) => UniversalAuth.restore(record),
      jsonColumns: ["clientSecretTrustedIps"]
    });
  }

  async findByClientId(clientId: string, options?: TReadOptions): Promise<UniversalAuth | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.IdentityUniversalAuth)
        .where({ clientId })
        .first(WITH_VERSION)) as TUniversalAuthRecord | undefined;
      return row ? this.toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityUniversalAuthByClientId" });
    }
  }
}
