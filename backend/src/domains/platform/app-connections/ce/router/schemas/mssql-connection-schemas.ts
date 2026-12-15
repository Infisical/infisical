import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { MsSqlConnectionMethod } from "../../models/providers/mssql/mssql-connection-enums";
import {
  MsSqlConnectionAccessTokenCredentialsSchema,
  ValidateMsSqlConnectionCredentialsSchema
} from "../../models/providers/mssql/mssql-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseMsSqlConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.MsSql)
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
