import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { SnowflakeConnectionMethod } from "./snowflake-connection-enums";

export const SnowflakeConnectionAccessTokenCredentialsSchema = z.object({
  account: z.string().trim().min(1, "Account required").describe(AppConnections.CREDENTIALS.SNOWFLAKE.account),
  username: z.string().trim().min(1, "Username required").describe(AppConnections.CREDENTIALS.SNOWFLAKE.username),
  password: z
    .string()
    .trim()
    .min(1, "Programmatic Access Token required")
    .describe(AppConnections.CREDENTIALS.SNOWFLAKE.password)
});

const BaseSnowflakeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Snowflake)
});

export const SnowflakeConnectionSchema = BaseSnowflakeConnectionSchema.extend({
  method: z.literal(SnowflakeConnectionMethod.UsernameAndToken),
  credentials: SnowflakeConnectionAccessTokenCredentialsSchema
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

export const ValidateSnowflakeConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(SnowflakeConnectionMethod.UsernameAndToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Snowflake).method),
    credentials: SnowflakeConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Snowflake).credentials
    )
  })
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
