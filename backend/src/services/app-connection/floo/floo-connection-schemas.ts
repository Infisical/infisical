import z from "zod";

import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "@app/services/app-connection/app-connection-schemas";

import { APP_CONNECTION_NAME_MAP } from "../app-connection-maps";
import { FlooConnectionMethod } from "./floo-connection-enums";

export const FlooConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").max(1000).describe("The Floo API key used to authenticate with Floo.")
});

const BaseFlooConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnection.Floo) });

export const FlooConnectionSchema = BaseFlooConnectionSchema.extend({
  method: z.literal(FlooConnectionMethod.ApiKey),
  credentials: FlooConnectionApiKeyCredentialsSchema
});

export const SanitizedFlooConnectionSchema = z.discriminatedUnion("method", [
  BaseFlooConnectionSchema.extend({
    method: z.literal(FlooConnectionMethod.ApiKey),
    credentials: FlooConnectionApiKeyCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnection.Floo]} (API Key)` }))
]);

export const ValidateFlooConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(FlooConnectionMethod.ApiKey),
    credentials: FlooConnectionApiKeyCredentialsSchema
  })
]);

export const CreateFlooConnectionSchema = ValidateFlooConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnection.Floo)
);

export const UpdateFlooConnectionSchema = z
  .object({
    credentials: FlooConnectionApiKeyCredentialsSchema.optional()
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnection.Floo));

export const FlooConnectionListItemSchema = z
  .object({
    name: z.literal("Floo"),
    app: z.literal(AppConnection.Floo),
    methods: z.nativeEnum(FlooConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnection.Floo] }));
