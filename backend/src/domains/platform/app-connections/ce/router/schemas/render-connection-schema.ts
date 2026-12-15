import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { RenderConnectionMethod } from "../../models/providers/render/render-connection-enums";
import {
  RenderConnectionApiKeyCredentialsSchema,
  ValidateRenderConnectionCredentialsSchema
} from "../../models/providers/render/render-connection-schema";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseRenderConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Render) });

export const SanitizedRenderConnectionSchema = z.discriminatedUnion("method", [
  BaseRenderConnectionSchema.extend({
    method: z.literal(RenderConnectionMethod.ApiKey),
    credentials: RenderConnectionApiKeyCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Render]} (API Key)` }))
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
