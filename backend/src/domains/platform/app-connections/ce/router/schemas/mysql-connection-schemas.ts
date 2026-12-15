import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { MySqlConnectionMethod } from "../../models/providers/mysql/mysql-connection-enums";
import {
  MySqlConnectionAccessTokenCredentialsSchema,
  ValidateMySqlConnectionCredentialsSchema
} from "../../models/providers/mysql/mysql-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseMySqlConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.MySql) });

export const SanitizedMySqlConnectionSchema = z.discriminatedUnion("method", [
  BaseMySqlConnectionSchema.extend({
    method: z.literal(MySqlConnectionMethod.UsernameAndPassword),
    credentials: MySqlConnectionAccessTokenCredentialsSchema.pick({
      host: true,
      database: true,
      port: true,
      username: true,
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.MySql]} (Username and Password)` })
  )
]);

export const CreateMySqlConnectionSchema = ValidateMySqlConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.MySql, {
    supportsPlatformManagedCredentials: true,
    supportsGateways: true
  })
);

export const UpdateMySqlConnectionSchema = z
  .object({
    credentials: MySqlConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.MySql).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.MySql, {
      supportsPlatformManagedCredentials: true,
      supportsGateways: true
    })
  );

export const MySqlConnectionListItemSchema = z
  .object({
    name: z.literal("MySQL"),
    app: z.literal(AppConnectionProvider.MySql),
    methods: z.nativeEnum(MySqlConnectionMethod).array(),
    supportsPlatformManagement: z.literal(true)
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.MySql] }));
