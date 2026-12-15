import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { SpaceliftConnectionMethod } from "../../models/providers/spacelift/spacelift-connection-enums";
import {
  SpaceliftConnectionApiKeyCredentialsSchema,
  ValidateSpaceliftConnectionCredentialsSchema
} from "../../models/providers/spacelift/spacelift-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseSpaceliftConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Spacelift)
});

export const SanitizedSpaceliftConnectionSchema = z.discriminatedUnion("method", [
  BaseSpaceliftConnectionSchema.extend({
    method: z.literal(SpaceliftConnectionMethod.ApiKeySecret),
    credentials: SpaceliftConnectionApiKeyCredentialsSchema.pick({ apiUrl: true, apiKeyId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Spacelift]} (API Key)` }))
]);

export const CreateSpaceliftConnectionSchema = ValidateSpaceliftConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Spacelift)
);

export const UpdateSpaceliftConnectionSchema = z
  .object({
    credentials: SpaceliftConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Spacelift).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Spacelift));

export const SpaceliftConnectionListItemSchema = z
  .object({
    name: z.literal("Spacelift"),
    app: z.literal(AppConnectionProvider.Spacelift),
    methods: z.nativeEnum(SpaceliftConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Spacelift] }));
