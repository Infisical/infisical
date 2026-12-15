import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { ClickHouseConnectionMethod } from "../../models/providers/clickhouse/clickhouse-connection-enums";
import {
  ClickHouseConnectionUsernameAndPasswordCredentialsSchema,
  ValidateClickHouseConnectionCredentialsSchema
} from "../../models/providers/clickhouse/clickhouse-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseClickHouseConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.ClickHouse)
});

export const SanitizedClickHouseConnectionSchema = z.discriminatedUnion("method", [
  BaseClickHouseConnectionSchema.extend({
    method: z.literal(ClickHouseConnectionMethod.UsernameAndPassword),
    credentials: ClickHouseConnectionUsernameAndPasswordCredentialsSchema.pick({
      host: true,
      database: true,
      port: true,
      username: true,
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ClickHouse]} (Username and Password)` })
  )
]);

export const CreateClickHouseConnectionSchema = ValidateClickHouseConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.ClickHouse, {
    supportsPlatformManagedCredentials: false,
    supportsGateways: true
  })
);

export const UpdateClickHouseConnectionSchema = z
  .object({
    credentials: ClickHouseConnectionUsernameAndPasswordCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.ClickHouse).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.ClickHouse, {
      supportsPlatformManagedCredentials: false,
      supportsGateways: true
    })
  );

export const ClickHouseConnectionListItemSchema = z
  .object({
    name: z.literal("ClickHouse"),
    app: z.literal(AppConnectionProvider.ClickHouse),
    methods: z.nativeEnum(ClickHouseConnectionMethod).array(),
    supportsPlatformManagement: z.literal(false)
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.ClickHouse] }));
