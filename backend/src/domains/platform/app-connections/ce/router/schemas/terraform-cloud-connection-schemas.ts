import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { TerraformCloudConnectionMethod } from "../../models/providers/terraform-cloud/terraform-cloud-connection-enums";
import {
  TerraformCloudConnectionAccessTokenCredentialsSchema,
  ValidateTerraformCloudConnectionCredentialsSchema
} from "../../models/providers/terraform-cloud/terraform-cloud-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseTerraformCloudConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.TerraformCloud)
});

export const SanitizedTerraformCloudConnectionSchema = z.discriminatedUnion("method", [
  BaseTerraformCloudConnectionSchema.extend({
    method: z.literal(TerraformCloudConnectionMethod.ApiToken),
    credentials: TerraformCloudConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.TerraformCloud]} (API Token)` }))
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
