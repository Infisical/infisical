import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { IncidentIoConnectionMethod } from "./incident-io-connection-enums";

export const IncidentIoConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(1, "API key required")
    .max(1024, "API key cannot exceed 1024 characters")
    .describe(AppConnections.CREDENTIALS.INCIDENT_IO.apiKey)
});

export const BaseIncidentIoConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.IncidentIo)
});

export const IncidentIoConnectionSchema = BaseIncidentIoConnectionSchema.extend({
  method: z.literal(IncidentIoConnectionMethod.ApiKey),
  credentials: IncidentIoConnectionApiKeyCredentialsSchema
});

export const ValidateIncidentIoConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(IncidentIoConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.IncidentIo).method),
    credentials: IncidentIoConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.IncidentIo).credentials
    )
  })
]);
