import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { VenafiConnectionMethod, VenafiRegion } from "./venafi-connection-enums";

export const VenafiConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API key required").max(256, "API key cannot exceed 256 characters"),
  region: z.nativeEnum(VenafiRegion).describe("The region of the Venafi TLS Protect Cloud instance")
});

const BaseVenafiConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Venafi) });

export const VenafiConnectionSchema = BaseVenafiConnectionSchema.extend({
  method: z.literal(VenafiConnectionMethod.ApiKey),
  credentials: VenafiConnectionApiKeyCredentialsSchema
});

export const SanitizedVenafiConnectionSchema = z.discriminatedUnion("method", [
  BaseVenafiConnectionSchema.extend({
    method: z.literal(VenafiConnectionMethod.ApiKey),
    credentials: VenafiConnectionApiKeyCredentialsSchema.pick({ region: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Venafi]} (API Key)` }))
]);

export const ValidateVenafiConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(VenafiConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Venafi).method),
    credentials: VenafiConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Venafi).credentials
    )
  })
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
