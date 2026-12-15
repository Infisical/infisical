import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { DevinConnectionMethod } from "../../models/providers/devin/devin-connection-enums";
import {
  DevinConnectionApiKeyCredentialsSchema,
  ValidateDevinConnectionCredentialsSchema
} from "../../models/providers/devin/devin-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseDevinConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Devin) });

export const SanitizedDevinConnectionSchema = z.discriminatedUnion("method", [
  BaseDevinConnectionSchema.extend({
    method: z.literal(DevinConnectionMethod.ApiKey),
    credentials: DevinConnectionApiKeyCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Devin]} (API Key)` }))
]);

export const CreateDevinConnectionSchema = ValidateDevinConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Devin)
);

export const UpdateDevinConnectionSchema = z
  .object({
    credentials: DevinConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Devin).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Devin));

export const DevinConnectionListItemSchema = z
  .object({
    name: z.literal("Devin"),
    app: z.literal(AppConnectionProvider.Devin),
    methods: z.nativeEnum(DevinConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Devin] }));
