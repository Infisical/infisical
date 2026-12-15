import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { ImpervaConnectionMethod } from "../../models/providers/imperva/imperva-connection-enums";
import {
  ImpervaConnectionApiKeyCredentialsSchema,
  ValidateImpervaConnectionCredentialsSchema
} from "../../models/providers/imperva/imperva-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseImpervaConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Imperva)
});

export const SanitizedImpervaConnectionSchema = z.discriminatedUnion("method", [
  BaseImpervaConnectionSchema.extend({
    method: z.literal(ImpervaConnectionMethod.ApiKey),
    credentials: ImpervaConnectionApiKeyCredentialsSchema.pick({
      apiId: true,
      accountId: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Imperva]} (API Key)` }))
]);

export const CreateImpervaConnectionSchema = ValidateImpervaConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Imperva, {
    supportsGateways: true
  })
);

export const UpdateImpervaConnectionSchema = z
  .object({
    credentials: ImpervaConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Imperva).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Imperva, {
      supportsGateways: true
    })
  );

export const ImpervaConnectionListItemSchema = z
  .object({
    name: z.literal("Imperva"),
    app: z.literal(AppConnectionProvider.Imperva),
    methods: z.nativeEnum(ImpervaConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Imperva] }));
