import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { VercelConnectionMethod } from "../../models/providers/vercel/vercel-connection-enums";
import {
  VercelConnectionAccessTokenCredentialsSchema,
  ValidateVercelConnectionCredentialsSchema
} from "../../models/providers/vercel/vercel-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseVercelConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Vercel)
});

export const SanitizedVercelConnectionSchema = z.discriminatedUnion("method", [
  BaseVercelConnectionSchema.extend({
    method: z.literal(VercelConnectionMethod.ApiToken),
    credentials: VercelConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Vercel]} (API Token)` }))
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
