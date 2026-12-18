import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { MongoDBConnectionMethod } from "./mongodb-connection-enums";

export const BaseMongoDBUsernameAndPasswordConnectionSchema = z.object({
  host: z.string().toLowerCase().min(1),
  port: z.coerce.number(),
  username: z.string().min(1),
  password: z.string().min(1),
  database: z.string().min(1).trim(),

  tlsRejectUnauthorized: z.boolean(),
  tlsEnabled: z.boolean(),
  tlsCertificate: z
    .string()
    .trim()
    .transform((value) => value || undefined)
    .optional()
});

export const MongoDBConnectionAccessTokenCredentialsSchema = BaseMongoDBUsernameAndPasswordConnectionSchema;

export const BaseMongoDBConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.MongoDB)
});

export const MongoDBConnectionSchema = BaseMongoDBConnectionSchema.extend({
  method: z.literal(MongoDBConnectionMethod.UsernameAndPassword),
  credentials: MongoDBConnectionAccessTokenCredentialsSchema
});

export const ValidateMongoDBConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(MongoDBConnectionMethod.UsernameAndPassword)
      .describe(AppConnections.CREATE(AppConnectionProvider.MongoDB).method),
    credentials: MongoDBConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.MongoDB).credentials
    )
  })
]);
