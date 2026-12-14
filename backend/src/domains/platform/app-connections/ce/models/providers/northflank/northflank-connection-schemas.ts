import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { NorthflankConnectionMethod } from "./northflank-connection-enums";

export const NorthflankConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.NORTHFLANK.apiToken)
});

const BaseNorthflankConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Northflank)
});

export const NorthflankConnectionSchema = BaseNorthflankConnectionSchema.extend({
  method: z.literal(NorthflankConnectionMethod.ApiToken),
  credentials: NorthflankConnectionApiTokenCredentialsSchema
});

export const SanitizedNorthflankConnectionSchema = z.discriminatedUnion("method", [
  BaseNorthflankConnectionSchema.extend({
    method: z.literal(NorthflankConnectionMethod.ApiToken),
    credentials: NorthflankConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Northflank]} (API Token)` }))
]);

export const ValidateNorthflankConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(NorthflankConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Northflank).method),
    credentials: NorthflankConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Northflank).credentials
    )
  })
]);

export const CreateNorthflankConnectionSchema = ValidateNorthflankConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Northflank)
);

export const UpdateNorthflankConnectionSchema = z
  .object({
    credentials: NorthflankConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Northflank).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Northflank));

export const NorthflankConnectionListItemSchema = z
  .object({
    name: z.literal("Northflank"),
    app: z.literal(AppConnectionProvider.Northflank),
    methods: z.nativeEnum(NorthflankConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Northflank] }));
