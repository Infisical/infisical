import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { VenafiConnectionMethod } from "../../models/providers/venafi/venafi-connection-enums";
import {
  VenafiConnectionApiKeyCredentialsSchema,
  ValidateVenafiConnectionCredentialsSchema
} from "../../models/providers/venafi/venafi-connection-schema";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseVenafiConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Venafi) });

export const SanitizedVenafiConnectionSchema = z.discriminatedUnion("method", [
  BaseVenafiConnectionSchema.extend({
    method: z.literal(VenafiConnectionMethod.ApiKey),
    credentials: VenafiConnectionApiKeyCredentialsSchema.pick({ region: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Venafi]} (API Key)` }))
]);

export const CreateVenafiConnectionSchema = ValidateVenafiConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Venafi)
);

export const UpdateVenafiConnectionSchema = z
  .object({
    credentials: VenafiConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Venafi).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Venafi));

export const VenafiConnectionListItemSchema = z
  .object({
    name: z.literal("Venafi TLS Protect Cloud"),
    app: z.literal(AppConnectionProvider.Venafi),
    methods: z.nativeEnum(VenafiConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Venafi] }));
