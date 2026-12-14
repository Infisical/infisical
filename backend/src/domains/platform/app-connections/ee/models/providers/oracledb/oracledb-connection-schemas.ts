import z from "zod";

import { AppConnections } from "../../../../ce/models/app-connection-api-docs";
import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../../../ce/models/app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../../../ce/models/app-connection-schemas";
import { BaseSqlUsernameAndPasswordConnectionSchema } from "../../../../ce/models/providers/shared-sql/sql-connection-schemas";
import { OracleDBConnectionMethod } from "./oracledb-connection-enums";

export const OracleDBConnectionCredentialsSchema = BaseSqlUsernameAndPasswordConnectionSchema;

const BaseOracleDBConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OracleDB) });

export const OracleDBConnectionSchema = BaseOracleDBConnectionSchema.extend({
  method: z.literal(OracleDBConnectionMethod.UsernameAndPassword),
  credentials: OracleDBConnectionCredentialsSchema
});

export const SanitizedOracleDBConnectionSchema = z.discriminatedUnion("method", [
  BaseOracleDBConnectionSchema.extend({
    method: z.literal(OracleDBConnectionMethod.UsernameAndPassword),
    credentials: OracleDBConnectionCredentialsSchema.pick({
      host: true,
      database: true,
      port: true,
      username: true,
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OracleDB]} (Username and Password)` })
  )
]);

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

export const CreateOracleDBConnectionSchema = ValidateOracleDBConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OracleDB, {
    supportsPlatformManagedCredentials: true,
    supportsGateways: true
  })
);

export const UpdateOracleDBConnectionSchema = z
  .object({
    credentials: OracleDBConnectionCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.OracleDB).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OracleDB, {
      supportsPlatformManagedCredentials: true,
      supportsGateways: true
    })
  );

export const OracleDBConnectionListItemSchema = z
  .object({
    name: z.literal("OracleDB"),
    app: z.literal(AppConnectionProvider.OracleDB),
    methods: z.nativeEnum(OracleDBConnectionMethod).array(),
    supportsPlatformManagement: z.literal(true)
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OracleDB] }));
