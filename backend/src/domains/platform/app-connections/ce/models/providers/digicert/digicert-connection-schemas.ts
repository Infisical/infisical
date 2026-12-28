import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { DigiCertConnectionMethod, DigiCertRegion } from "./digicert-connection-enums";

export const DigiCertConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").describe(AppConnections.CREDENTIALS.DIGICERT.apiKey),
  region: z.nativeEnum(DigiCertRegion).describe(AppConnections.CREDENTIALS.DIGICERT.region)
});

export const BaseDigiCertConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.DigiCert)
});

export const DigiCertConnectionSchema = BaseDigiCertConnectionSchema.extend({
  method: z.literal(DigiCertConnectionMethod.ApiKey),
  credentials: DigiCertConnectionApiKeyCredentialsSchema
});

export const ValidateDigiCertConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DigiCertConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.DigiCert).method),
    credentials: DigiCertConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.DigiCert).credentials
    )
  })
]);
