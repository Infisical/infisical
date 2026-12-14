import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { TerraformCloudConnectionMethod } from "./terraform-cloud-connection-enums";

export const TerraformCloudConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.TERRAFORM_CLOUD.apiToken)
});

const BaseTerraformCloudConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TerraformCloud)
});

export const TerraformCloudConnectionSchema = BaseTerraformCloudConnectionSchema.extend({
  method: z.literal(TerraformCloudConnectionMethod.ApiToken),
  credentials: TerraformCloudConnectionAccessTokenCredentialsSchema
});

export const SanitizedTerraformCloudConnectionSchema = z.discriminatedUnion("method", [
  BaseTerraformCloudConnectionSchema.extend({
    method: z.literal(TerraformCloudConnectionMethod.ApiToken),
    credentials: TerraformCloudConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.TerraformCloud]} (API Token)` }))
]);

export const ValidateTerraformCloudConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(TerraformCloudConnectionMethod.ApiToken)
      .describe(AppConnections?.CREATE(AppConnectionProvider.TerraformCloud).method),
    credentials: TerraformCloudConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.TerraformCloud).credentials
    )
  })
]);

export const CreateTerraformCloudConnectionSchema = ValidateTerraformCloudConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.TerraformCloud)
);

export const UpdateTerraformCloudConnectionSchema = z
  .object({
    credentials: TerraformCloudConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.TerraformCloud).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.TerraformCloud));

export const TerraformCloudConnectionListItemSchema = z
  .object({
    name: z.literal("Terraform Cloud"),
    app: z.literal(AppConnectionProvider.TerraformCloud),
    methods: z.nativeEnum(TerraformCloudConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.TerraformCloud] }));
