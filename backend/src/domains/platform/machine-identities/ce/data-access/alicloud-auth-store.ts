import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { AliCloudAuth, TAliCloudAuthRecord } from "../models/alicloud-auth";
import { TAliCloudAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class AliCloudAuthStore
  extends AuthMethodStore<AliCloudAuth, TAliCloudAuthRecord>
  implements TAliCloudAuthStore
{
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityAliCloudAuth,
      name: "IdentityAliCloudAuth",
      restore: (record) => AliCloudAuth.restore(record),
      withoutAccessTokenPeriod: true
    });
  }
}
