import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { SpiffeAuth, TSpiffeAuthRecord } from "../models/spiffe-auth";
import { TSpiffeAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class SpiffeAuthStore extends AuthMethodStore<SpiffeAuth, TSpiffeAuthRecord> implements TSpiffeAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentitySpiffeAuth,
      name: "IdentitySpiffeAuth",
      restore: (record) => SpiffeAuth.restore(record),
      withoutAccessTokenPeriod: true
    });
  }

  async updateCachedBundle({
    id,
    encryptedCachedBundleJwks,
    cachedBundleLastRefreshedAt
  }: {
    id: string;
    encryptedCachedBundleJwks: Buffer;
    cachedBundleLastRefreshedAt: Date;
  }): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.IdentitySpiffeAuth)
        .where({ id })
        .update({ encryptedCachedBundleJwks, cachedBundleLastRefreshedAt });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentitySpiffeAuthCachedBundle" });
    }
  }
}
