import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { VenafiConnectionMethod, VenafiRegion } from "./venafi-connection-enums";

export const VenafiConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API key required").max(256, "API key cannot exceed 256 characters"),
  region: z.nativeEnum(VenafiRegion).describe("The region of the Venafi TLS Protect Cloud instance")
});

export const BaseVenafiConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Venafi)
});

export const VenafiConnectionSchema = BaseVenafiConnectionSchema.extend({
  method: z.literal(VenafiConnectionMethod.ApiKey),
  credentials: VenafiConnectionApiKeyCredentialsSchema
});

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
