import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { RedisConnectionMethod } from "../../models/providers/redis/redis-connection-enums";
import {
  RedisConnectionAccessTokenCredentialsSchema,
  ValidateRedisConnectionCredentialsSchema
} from "../../models/providers/redis/redis-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseRedisConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Redis) });

export const SanitizedRedisConnectionSchema = z.discriminatedUnion("method", [
  BaseRedisConnectionSchema.extend({
    method: z.literal(RedisConnectionMethod.UsernameAndPassword),
    credentials: RedisConnectionAccessTokenCredentialsSchema.pick({
      host: true,
      port: true,
      username: true,
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Redis]} (Username and Password)` })
  )
]);

export const CreateRedisConnectionSchema = ValidateRedisConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Redis, {
    supportsPlatformManagedCredentials: false,
    supportsGateways: false
  })
);

export const UpdateRedisConnectionSchema = z
  .object({
    credentials: RedisConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Redis).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Redis, {
      supportsPlatformManagedCredentials: false,
      supportsGateways: false
    })
  );

export const RedisConnectionListItemSchema = z
  .object({
    name: z.literal("Redis"),
    app: z.literal(AppConnectionProvider.Redis),
    methods: z.nativeEnum(RedisConnectionMethod).array(),
    supportsPlatformManagement: z.literal(false)
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Redis] }));
