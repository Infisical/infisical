import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { BaseSqlUsernameAndPasswordConnectionSchema } from "../shared-sql/sql-connection-schemas";
import { MsSqlConnectionMethod } from "./mssql-connection-enums";

export const MsSqlConnectionAccessTokenCredentialsSchema = BaseSqlUsernameAndPasswordConnectionSchema;

export const BaseMsSqlConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.MsSql)
});

export const MsSqlConnectionSchema = BaseMsSqlConnectionSchema.extend({
  method: z.literal(MsSqlConnectionMethod.UsernameAndPassword),
  credentials: MsSqlConnectionAccessTokenCredentialsSchema
});

export const ValidateMsSqlConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(MsSqlConnectionMethod.UsernameAndPassword)
      .describe(AppConnections.CREATE(AppConnectionProvider.MsSql).method),
    credentials: MsSqlConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.MsSql).credentials
    )
  })
]);
