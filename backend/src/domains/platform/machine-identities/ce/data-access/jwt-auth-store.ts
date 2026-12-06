import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { JwtAuth, TJwtAuthRecord } from "../models/jwt-auth";
import { TJwtAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class JwtAuthStore extends AuthMethodStore<JwtAuth, TJwtAuthRecord> implements TJwtAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityJwtAuth,
      name: "IdentityJwtAuth",
      restore: (record) => JwtAuth.restore(record)
    });
  }
}
