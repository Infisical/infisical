import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { HumanitecConnectionMethod } from "./humanitec-connection-enums";

export const HumanitecConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required")
});

const BaseHumanitecConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Humanitec)
});

export const HumanitecConnectionSchema = BaseHumanitecConnectionSchema.extend({
  method: z.literal(HumanitecConnectionMethod.ApiToken),
  credentials: HumanitecConnectionAccessTokenCredentialsSchema
});

export const SanitizedHumanitecConnectionSchema = z.discriminatedUnion("method", [
  BaseHumanitecConnectionSchema.extend({
    method: z.literal(HumanitecConnectionMethod.ApiToken),
    credentials: HumanitecConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Humanitec]} (API Token)` }))
]);

export const ValidateHumanitecConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(HumanitecConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Humanitec).method),
    credentials: HumanitecConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Humanitec).credentials
    )
  })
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
