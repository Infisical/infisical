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
import { MySqlConnectionMethod } from "./mysql-connection-enums";

export const MySqlConnectionAccessTokenCredentialsSchema = BaseSqlUsernameAndPasswordConnectionSchema;

const BaseMySqlConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.MySql) });

export const MySqlConnectionSchema = BaseMySqlConnectionSchema.extend({
  method: z.literal(MySqlConnectionMethod.UsernameAndPassword),
  credentials: MySqlConnectionAccessTokenCredentialsSchema
});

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
