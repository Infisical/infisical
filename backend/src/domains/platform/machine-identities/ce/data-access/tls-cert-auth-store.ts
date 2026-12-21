import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { TlsCertAuth, TTlsCertAuthRecord } from "../models/tls-cert-auth";
import { TTlsCertAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class TlsCertAuthStore extends AuthMethodStore<TlsCertAuth, TTlsCertAuthRecord> implements TTlsCertAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityTlsCertAuth,
      name: "IdentityTlsCertAuth",
      restore: (record) => TlsCertAuth.restore(record),
      withoutAccessTokenPeriod: true
    });
  }
}
