import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { GcpAuth, TGcpAuthRecord } from "../models/gcp-auth";
import { TGcpAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class GcpAuthStore extends AuthMethodStore<GcpAuth, TGcpAuthRecord> implements TGcpAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityGcpAuth,
      name: "IdentityGcpAuth",
      restore: (record) => GcpAuth.restore(record)
    });
  }
}
