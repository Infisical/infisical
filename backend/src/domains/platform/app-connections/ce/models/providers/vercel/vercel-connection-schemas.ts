import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { VercelConnectionMethod } from "./vercel-connection-enums";

export const VercelConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.VERCEL.apiToken)
});

const BaseVercelConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Vercel)
});

export const VercelConnectionSchema = BaseVercelConnectionSchema.extend({
  method: z.literal(VercelConnectionMethod.ApiToken),
  credentials: VercelConnectionAccessTokenCredentialsSchema
});

export const SanitizedVercelConnectionSchema = z.discriminatedUnion("method", [
  BaseVercelConnectionSchema.extend({
    method: z.literal(VercelConnectionMethod.ApiToken),
    credentials: VercelConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Vercel]} (API Token)` }))
]);

export const ValidateVercelConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(VercelConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Vercel).method),
    credentials: VercelConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Vercel).credentials
    )
  })
]);

export const CreateVercelConnectionSchema = ValidateVercelConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Vercel)
);

export const UpdateVercelConnectionSchema = z
  .object({
    credentials: VercelConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Vercel).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Vercel));

export const VercelConnectionListItemSchema = z
  .object({
    name: z.literal("Vercel"),
    app: z.literal(AppConnectionProvider.Vercel),
    methods: z.nativeEnum(VercelConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Vercel] }));
