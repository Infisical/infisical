import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseNetlifyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Netlify)
});

export const NetlifyConnectionSchema = BaseNetlifyConnectionSchema.extend({
  method: NetlifyConnectionMethodSchema,
  credentials: NetlifyConnectionAccessTokenCredentialsSchema
});

export const ValidateNetlifyConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: NetlifyConnectionMethodSchema,
    credentials: NetlifyConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Netlify).credentials
    )
  })
]);
