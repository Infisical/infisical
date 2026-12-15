import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { NetlifyConnectionMethod } from "../../models/providers/netlify/netlify-connection-constants";
import {
  NetlifyConnectionMethodSchema,
  NetlifyConnectionAccessTokenCredentialsSchema,
  ValidateNetlifyConnectionCredentialsSchema
} from "../../models/providers/netlify/netlify-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseNetlifyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Netlify)
});

export const SanitizedNetlifyConnectionSchema = z.discriminatedUnion("method", [
  BaseNetlifyConnectionSchema.extend({
    method: NetlifyConnectionMethodSchema,
    credentials: NetlifyConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Netlify]} (Access Token)` }))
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
