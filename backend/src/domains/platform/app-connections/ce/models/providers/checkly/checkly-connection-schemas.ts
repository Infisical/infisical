import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { ChecklyConnectionMethod } from "./checkly-connection-constants";

export const ChecklyConnectionMethodSchema = z
  .nativeEnum(ChecklyConnectionMethod)
  .describe(AppConnections.CREATE(AppConnectionProvider.Checkly).method);

export const ChecklyConnectionAccessTokenCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").max(255).describe(AppConnections.CREDENTIALS.CHECKLY.apiKey)
});

export const BaseChecklyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Checkly)
});

export const ChecklyConnectionSchema = BaseChecklyConnectionSchema.extend({
  method: ChecklyConnectionMethodSchema,
  credentials: ChecklyConnectionAccessTokenCredentialsSchema
});

export const ValidateChecklyConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: ChecklyConnectionMethodSchema,
    credentials: ChecklyConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Checkly).credentials
    )
  })
]);
