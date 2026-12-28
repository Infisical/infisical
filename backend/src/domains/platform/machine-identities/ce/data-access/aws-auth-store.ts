import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { AwsAuth, TAwsAuthRecord } from "../models/aws-auth";
import { TAwsAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class AwsAuthStore extends AuthMethodStore<AwsAuth, TAwsAuthRecord> implements TAwsAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityAwsAuth,
      name: "IdentityAwsAuth",
      restore: (record) => AwsAuth.restore(record)
    });
  }
}
