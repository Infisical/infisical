import z from "zod";

import { AppConnections } from "../../../../ce/models/app-connection-api-docs";
import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import { BaseAppConnectionSchema } from "../../../../ce/models/app-connection-schemas";
import { BaseSqlUsernameAndPasswordConnectionSchema } from "../../../../ce/models/providers/shared-sql/sql-connection-schemas";
import { OracleDBConnectionMethod } from "./oracledb-connection-enums";

export const OracleDBConnectionCredentialsSchema = BaseSqlUsernameAndPasswordConnectionSchema;

export const BaseOracleDBConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OracleDB)
});

export const OracleDBConnectionSchema = BaseOracleDBConnectionSchema.extend({
  method: z.literal(OracleDBConnectionMethod.UsernameAndPassword),
  credentials: OracleDBConnectionCredentialsSchema
});

export const ValidateOracleDBConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OracleDBConnectionMethod.UsernameAndPassword)
      .describe(AppConnections.CREATE(AppConnectionProvider.OracleDB).method),
    credentials: OracleDBConnectionCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OracleDB).credentials
    )
  })
]);
