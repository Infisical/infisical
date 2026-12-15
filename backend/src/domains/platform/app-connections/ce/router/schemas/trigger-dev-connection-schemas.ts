import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { TriggerDevConnectionMethod } from "../../models/providers/trigger-dev/trigger-dev-connection-enums";
import {
  TriggerDevConnectionApiKeyCredentialsSchema,
  ValidateTriggerDevConnectionCredentialsSchema
} from "../../models/providers/trigger-dev/trigger-dev-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseTriggerDevConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TriggerDev)
});

export const SanitizedTriggerDevConnectionSchema = z.discriminatedUnion("method", [
  BaseTriggerDevConnectionSchema.extend({
    method: z.literal(TriggerDevConnectionMethod.ApiKey),
    // instanceUrl is not a secret, so it is safe to expose in the sanitized response
    credentials: TriggerDevConnectionApiKeyCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.TriggerDev]} (API Key)` }))
]);

export const CreateTriggerDevConnectionSchema = ValidateTriggerDevConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.TriggerDev)
);

export const UpdateTriggerDevConnectionSchema = z
  .object({
    credentials: TriggerDevConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.TriggerDev).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.TriggerDev));

export const TriggerDevConnectionListItemSchema = z
  .object({
    name: z.literal("Trigger.dev"),
    app: z.literal(AppConnectionProvider.TriggerDev),
    methods: z.nativeEnum(TriggerDevConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.TriggerDev] }));
