import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { AzureAuth, TAzureAuthRecord } from "../models/azure-auth";
import { TAzureAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class AzureAuthStore extends AuthMethodStore<AzureAuth, TAzureAuthRecord> implements TAzureAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityAzureAuth,
      name: "IdentityAzureAuth",
      restore: (record) => AzureAuth.restore(record)
    });
  }
}
