import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { BaseSqlUsernameAndPasswordConnectionSchema } from "../shared-sql/sql-connection-schemas";
import { MySqlConnectionMethod } from "./mysql-connection-enums";

export const MySqlConnectionAccessTokenCredentialsSchema = BaseSqlUsernameAndPasswordConnectionSchema;

export const BaseMySqlConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.MySql)
});

export const MySqlConnectionSchema = BaseMySqlConnectionSchema.extend({
  method: z.literal(MySqlConnectionMethod.UsernameAndPassword),
  credentials: MySqlConnectionAccessTokenCredentialsSchema
});

export const ValidateMySqlConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(MySqlConnectionMethod.UsernameAndPassword)
      .describe(AppConnections.CREATE(AppConnectionProvider.MySql).method),
    credentials: MySqlConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.MySql).credentials
    )
  })
]);
