import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { HumanitecConnectionMethod } from "../../models/providers/humanitec/humanitec-connection-enums";
import {
  HumanitecConnectionAccessTokenCredentialsSchema,
  ValidateHumanitecConnectionCredentialsSchema
} from "../../models/providers/humanitec/humanitec-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseHumanitecConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Humanitec)
});

export const SanitizedHumanitecConnectionSchema = z.discriminatedUnion("method", [
  BaseHumanitecConnectionSchema.extend({
    method: z.literal(HumanitecConnectionMethod.ApiToken),
    credentials: HumanitecConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Humanitec]} (API Token)` }))
]);

export const CreateHumanitecConnectionSchema = ValidateHumanitecConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Humanitec)
);

export const UpdateHumanitecConnectionSchema = z
  .object({
    credentials: HumanitecConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Humanitec).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Humanitec));

export const HumanitecConnectionListItemSchema = z
  .object({
    name: z.literal("Humanitec"),
    app: z.literal(AppConnectionProvider.Humanitec),
    methods: z.nativeEnum(HumanitecConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Humanitec] }));
