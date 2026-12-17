import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { RedisConnectionMethod } from "./redis-connection-enums";

export const BaseRedisUsernameAndPasswordConnectionSchema = z.object({
  host: z.string().toLowerCase().min(1),
  port: z.coerce.number(),
  username: z.string().min(1),
  password: z.string().min(1).optional(),

  sslRejectUnauthorized: z.boolean(),
  sslEnabled: z.boolean(),
  sslCertificate: z
    .string()
    .trim()
    .transform((value) => value || undefined)
    .optional()
});

export const RedisConnectionAccessTokenCredentialsSchema = BaseRedisUsernameAndPasswordConnectionSchema;

export const BaseRedisConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Redis)
});

export const RedisConnectionSchema = BaseRedisConnectionSchema.extend({
  method: z.literal(RedisConnectionMethod.UsernameAndPassword),
  credentials: RedisConnectionAccessTokenCredentialsSchema
});

export const ValidateRedisConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(RedisConnectionMethod.UsernameAndPassword)
      .describe(AppConnections.CREATE(AppConnectionProvider.Redis).method),
    credentials: RedisConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Redis).credentials
    )
  })
]);
