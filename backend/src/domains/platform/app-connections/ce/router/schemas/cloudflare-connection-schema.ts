import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { CloudflareConnectionMethod } from "../../models/providers/cloudflare/cloudflare-connection-enum";
import {
  CloudflareConnectionApiTokenCredentialsSchema,
  ValidateCloudflareConnectionCredentialsSchema
} from "../../models/providers/cloudflare/cloudflare-connection-schema";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseCloudflareConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Cloudflare)
});

export const SanitizedCloudflareConnectionSchema = z.discriminatedUnion("method", [
  BaseCloudflareConnectionSchema.extend({
    method: z.literal(CloudflareConnectionMethod.APIToken),
    credentials: CloudflareConnectionApiTokenCredentialsSchema.pick({ accountId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Cloudflare]} (API Token)` }))
]);

export const CreateCloudflareConnectionSchema = ValidateCloudflareConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Cloudflare)
);

export const UpdateCloudflareConnectionSchema = z
  .object({
    credentials: CloudflareConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Cloudflare).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Cloudflare));

export const CloudflareConnectionListItemSchema = z
  .object({
    name: z.literal("Cloudflare"),
    app: z.literal(AppConnectionProvider.Cloudflare),
    methods: z.nativeEnum(CloudflareConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Cloudflare] }));
