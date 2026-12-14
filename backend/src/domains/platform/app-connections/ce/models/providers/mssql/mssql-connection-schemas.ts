import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { BaseSqlUsernameAndPasswordConnectionSchema } from "../shared-sql/sql-connection-schemas";
import { MsSqlConnectionMethod } from "./mssql-connection-enums";

export const MsSqlConnectionAccessTokenCredentialsSchema = BaseSqlUsernameAndPasswordConnectionSchema;

const BaseMsSqlConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.MsSql)
});

export const MsSqlConnectionSchema = BaseMsSqlConnectionSchema.extend({
  method: z.literal(MsSqlConnectionMethod.UsernameAndPassword),
  credentials: MsSqlConnectionAccessTokenCredentialsSchema
});

export const SanitizedMsSqlConnectionSchema = z.discriminatedUnion("method", [
  BaseMsSqlConnectionSchema.extend({
    method: z.literal(MsSqlConnectionMethod.UsernameAndPassword),
    credentials: MsSqlConnectionAccessTokenCredentialsSchema.pick({
      host: true,
      database: true,
      port: true,
      username: true,
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.MsSql]} (Username and Password)` })
  )
]);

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

export const CreateMsSqlConnectionSchema = ValidateMsSqlConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.MsSql, {
    supportsPlatformManagedCredentials: true,
    supportsGateways: true
  })
);

export const UpdateMsSqlConnectionSchema = z
  .object({
    credentials: MsSqlConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.MsSql).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.MsSql, {
      supportsPlatformManagedCredentials: true,
      supportsGateways: true
    })
  );

export const MsSqlConnectionListItemSchema = z
  .object({
    name: z.literal("Microsoft SQL Server"),
    app: z.literal(AppConnectionProvider.MsSql),
    methods: z.nativeEnum(MsSqlConnectionMethod).array(),
    supportsPlatformManagement: z.literal(true)
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.MsSql] }));
