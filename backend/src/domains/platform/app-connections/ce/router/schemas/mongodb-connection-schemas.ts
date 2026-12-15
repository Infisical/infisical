import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { MongoDBConnectionMethod } from "../../models/providers/mongodb/mongodb-connection-enums";
import {
  MongoDBConnectionAccessTokenCredentialsSchema,
  ValidateMongoDBConnectionCredentialsSchema
} from "../../models/providers/mongodb/mongodb-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseMongoDBConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.MongoDB) });

export const SanitizedMongoDBConnectionSchema = z.discriminatedUnion("method", [
  BaseMongoDBConnectionSchema.extend({
    method: z.literal(MongoDBConnectionMethod.UsernameAndPassword),
    credentials: MongoDBConnectionAccessTokenCredentialsSchema.pick({
      host: true,
      port: true,
      username: true,
      database: true,
      tlsEnabled: true,
      tlsRejectUnauthorized: true,
      tlsCertificate: true
    })
  })
]);

export const CreateMongoDBConnectionSchema = ValidateMongoDBConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.MongoDB, {
    supportsPlatformManagedCredentials: false,
    supportsGateways: false
  })
);

export const UpdateMongoDBConnectionSchema = z
  .object({
    credentials: MongoDBConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.MongoDB).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.MongoDB, {
      supportsPlatformManagedCredentials: false,
      supportsGateways: false
    })
  );

export const MongoDBConnectionListItemSchema = z.object({
  name: z.literal("MongoDB"),
  app: z.literal(AppConnectionProvider.MongoDB),
  methods: z.nativeEnum(MongoDBConnectionMethod).array(),
  supportsPlatformManagement: z.literal(false)
});
