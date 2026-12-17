import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { OciAuth, TOciAuthRecord } from "../models/oci-auth";
import { TOciAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class OciAuthStore extends AuthMethodStore<OciAuth, TOciAuthRecord> implements TOciAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityOciAuth,
      name: "IdentityOciAuth",
      restore: (record) => OciAuth.restore(record)
    });
  }
}
