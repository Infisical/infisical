import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { NetlifyConnectionMethod } from "./netlify-connection-constants";

export const NetlifyConnectionMethodSchema = z
  .nativeEnum(NetlifyConnectionMethod)
  .describe(AppConnections.CREATE(AppConnectionProvider.Netlify).method);

export const NetlifyConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.NETLIFY.accessToken)
});

const BaseNetlifyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Netlify)
});

export const NetlifyConnectionSchema = BaseNetlifyConnectionSchema.extend({
  method: NetlifyConnectionMethodSchema,
  credentials: NetlifyConnectionAccessTokenCredentialsSchema
});

export const SanitizedNetlifyConnectionSchema = z.discriminatedUnion("method", [
  BaseNetlifyConnectionSchema.extend({
    method: NetlifyConnectionMethodSchema,
    credentials: NetlifyConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Netlify]} (Access Token)` }))
]);

export const ValidateNetlifyConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: NetlifyConnectionMethodSchema,
    credentials: NetlifyConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Netlify).credentials
    )
  })
]);

export const CreateNetlifyConnectionSchema = ValidateNetlifyConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Netlify)
);

export const UpdateNetlifyConnectionSchema = z
  .object({
    credentials: NetlifyConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Netlify).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Netlify));

export const NetlifyConnectionListItemSchema = z
  .object({
    name: z.literal("Netlify"),
    app: z.literal(AppConnectionProvider.Netlify),
    methods: z.nativeEnum(NetlifyConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Netlify] }));
