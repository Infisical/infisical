import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { FireworksConnectionMethod } from "../../models/providers/fireworks/fireworks-connection-enums";
import {
  FireworksConnectionApiKeyCredentialsSchema,
  ValidateFireworksConnectionCredentialsSchema
} from "../../models/providers/fireworks/fireworks-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseFireworksConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Fireworks)
});

export const SanitizedFireworksConnectionSchema = z.discriminatedUnion("method", [
  BaseFireworksConnectionSchema.extend({
    method: z.literal(FireworksConnectionMethod.ApiKey),
    credentials: FireworksConnectionApiKeyCredentialsSchema.pick({ accountId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Fireworks]} (API Key)` }))
]);

export const CreateFireworksConnectionSchema = ValidateFireworksConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Fireworks)
);

export const UpdateFireworksConnectionSchema = z
  .object({
    credentials: FireworksConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Fireworks).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Fireworks));

export const FireworksConnectionListItemSchema = z
  .object({
    name: z.literal("Fireworks"),
    app: z.literal(AppConnectionProvider.Fireworks),
    methods: z.nativeEnum(FireworksConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Fireworks] }));
