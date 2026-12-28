import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { RenderConnectionMethod } from "./render-connection-enums";

export const RenderConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API key required").max(256, "API key cannot exceed 256 characters")
});

export const BaseRenderConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Render)
});

export const RenderConnectionSchema = BaseRenderConnectionSchema.extend({
  method: z.literal(RenderConnectionMethod.ApiKey),
  credentials: RenderConnectionApiKeyCredentialsSchema
});

export const ValidateRenderConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(RenderConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Render).method),
    credentials: RenderConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Render).credentials
    )
  })
]);
