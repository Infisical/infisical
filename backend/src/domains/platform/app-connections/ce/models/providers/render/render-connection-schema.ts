import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { RenderConnectionMethod } from "./render-connection-enums";

export const RenderConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API key required").max(256, "API key cannot exceed 256 characters")
});

const BaseRenderConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Render) });

export const RenderConnectionSchema = BaseRenderConnectionSchema.extend({
  method: z.literal(RenderConnectionMethod.ApiKey),
  credentials: RenderConnectionApiKeyCredentialsSchema
});

export const SanitizedRenderConnectionSchema = z.discriminatedUnion("method", [
  BaseRenderConnectionSchema.extend({
    method: z.literal(RenderConnectionMethod.ApiKey),
    credentials: RenderConnectionApiKeyCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Render]} (API Key)` }))
]);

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

export const CreateRenderConnectionSchema = ValidateRenderConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Render)
);

export const UpdateRenderConnectionSchema = z
  .object({
    credentials: RenderConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Render).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Render));

export const RenderConnectionListItemSchema = z
  .object({
    name: z.literal("Render"),
    app: z.literal(AppConnectionProvider.Render),
    methods: z.nativeEnum(RenderConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Render] }));
