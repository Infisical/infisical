import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { CoolifyConnectionMethod } from "../../models/providers/coolify/coolify-connection-enums";
import {
  CoolifyConnectionApiTokenCredentialsSchema,
  ValidateCoolifyConnectionCredentialsSchema
} from "../../models/providers/coolify/coolify-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseCoolifyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Coolify)
});

export const SanitizedCoolifyConnectionSchema = z.discriminatedUnion("method", [
  BaseCoolifyConnectionSchema.extend({
    method: z.literal(CoolifyConnectionMethod.ApiToken),
    credentials: CoolifyConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Coolify]} (API Token)` }))
]);

export const CreateCoolifyConnectionSchema = ValidateCoolifyConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Coolify, { supportsGateways: true })
);

export const UpdateCoolifyConnectionSchema = z
  .object({
    credentials: CoolifyConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Coolify).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Coolify, { supportsGateways: true }));

export const CoolifyConnectionListItemSchema = z
  .object({
    name: z.literal("Coolify"),
    app: z.literal(AppConnectionProvider.Coolify),
    methods: z.nativeEnum(CoolifyConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Coolify] }));
