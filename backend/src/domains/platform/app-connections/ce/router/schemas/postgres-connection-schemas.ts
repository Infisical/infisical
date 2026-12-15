import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { PostgresConnectionMethod } from "../../models/providers/postgres/postgres-connection-enums";
import {
  PostgresConnectionAccessTokenCredentialsSchema,
  ValidatePostgresConnectionCredentialsSchema
} from "../../models/providers/postgres/postgres-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BasePostgresConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Postgres) });

export const SanitizedPostgresConnectionSchema = z.discriminatedUnion("method", [
  BasePostgresConnectionSchema.extend({
    method: z.literal(PostgresConnectionMethod.UsernameAndPassword),
    credentials: PostgresConnectionAccessTokenCredentialsSchema.pick({
      host: true,
      database: true,
      port: true,
      username: true,
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Postgres]} (Username and Password)` })
  )
]);

export const CreatePostgresConnectionSchema = ValidatePostgresConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Postgres, {
    supportsPlatformManagedCredentials: true,
    supportsGateways: true
  })
);

export const UpdatePostgresConnectionSchema = z
  .object({
    credentials: PostgresConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Postgres).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Postgres, {
      supportsPlatformManagedCredentials: true,
      supportsGateways: true
    })
  );

export const PostgresConnectionListItemSchema = z
  .object({
    name: z.literal("PostgreSQL"),
    app: z.literal(AppConnectionProvider.Postgres),
    methods: z.nativeEnum(PostgresConnectionMethod).array(),
    supportsPlatformManagement: z.literal(true)
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Postgres] }));
