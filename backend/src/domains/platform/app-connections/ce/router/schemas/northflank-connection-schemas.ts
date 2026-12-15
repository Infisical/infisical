import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { NorthflankConnectionMethod } from "../../models/providers/northflank/northflank-connection-enums";
import {
  NorthflankConnectionApiTokenCredentialsSchema,
  ValidateNorthflankConnectionCredentialsSchema
} from "../../models/providers/northflank/northflank-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseNorthflankConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Northflank)
});

export const SanitizedNorthflankConnectionSchema = z.discriminatedUnion("method", [
  BaseNorthflankConnectionSchema.extend({
    method: z.literal(NorthflankConnectionMethod.ApiToken),
    credentials: NorthflankConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Northflank]} (API Token)` }))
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
