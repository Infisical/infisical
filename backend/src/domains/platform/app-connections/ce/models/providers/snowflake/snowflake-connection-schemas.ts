import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseSnowflakeConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Snowflake)
});

export const SnowflakeConnectionSchema = BaseSnowflakeConnectionSchema.extend({
  method: z.literal(SnowflakeConnectionMethod.UsernameAndToken),
  credentials: SnowflakeConnectionAccessTokenCredentialsSchema
});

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
