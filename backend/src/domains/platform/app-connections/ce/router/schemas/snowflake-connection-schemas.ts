import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { SnowflakeConnectionMethod } from "../../models/providers/snowflake/snowflake-connection-enums";
import {
  SnowflakeConnectionAccessTokenCredentialsSchema,
  ValidateSnowflakeConnectionCredentialsSchema
} from "../../models/providers/snowflake/snowflake-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseSnowflakeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Snowflake)
});

export const SanitizedSnowflakeConnectionSchema = z.discriminatedUnion("method", [
  BaseSnowflakeConnectionSchema.extend({
    method: z.literal(SnowflakeConnectionMethod.UsernameAndToken),
    credentials: SnowflakeConnectionAccessTokenCredentialsSchema.pick({
      account: true,
      username: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Snowflake]} (Username and Token)` })
  )
]);

export const CreateSnowflakeConnectionSchema = ValidateSnowflakeConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Snowflake)
);

export const UpdateSnowflakeConnectionSchema = z
  .object({
    credentials: SnowflakeConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Snowflake).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Snowflake));

export const SnowflakeConnectionListItemSchema = z
  .object({
    name: z.literal("Snowflake"),
    app: z.literal(AppConnectionProvider.Snowflake),
    methods: z.nativeEnum(SnowflakeConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Snowflake] }));
