import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { OctopusDeployConnectionMethod } from "./octopus-deploy-connection-enums";

export const OctopusDeployConnectionApiKeyCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .min(1, "Instance URL required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.OCTOPUS_DEPLOY.instanceUrl),
  apiKey: z.string().trim().min(1, "API key required").describe(AppConnections.CREDENTIALS.OCTOPUS_DEPLOY.apiKey)
});

const BaseOctopusDeployConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OctopusDeploy)
});

export const OctopusDeployConnectionSchema = z.discriminatedUnion("method", [
  BaseOctopusDeployConnectionSchema.extend({
    method: z.literal(OctopusDeployConnectionMethod.ApiKey),
    credentials: OctopusDeployConnectionApiKeyCredentialsSchema
  })
]);

export const SanitizedOctopusDeployConnectionSchema = z.discriminatedUnion("method", [
  BaseOctopusDeployConnectionSchema.extend({
    method: z.literal(OctopusDeployConnectionMethod.ApiKey),
    credentials: OctopusDeployConnectionApiKeyCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OctopusDeploy]} (API Key)` }))
]);

export const ValidateOctopusDeployConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OctopusDeployConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.OctopusDeploy).method),
    credentials: OctopusDeployConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OctopusDeploy).credentials
    )
  })
]);

export const CreateOctopusDeployConnectionSchema = ValidateOctopusDeployConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OctopusDeploy)
);

export const UpdateOctopusDeployConnectionSchema = z
  .object({
    credentials: OctopusDeployConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.OctopusDeploy).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OctopusDeploy));

export const OctopusDeployConnectionListItemSchema = z
  .object({
    name: z.literal("Octopus Deploy"),
    app: z.literal(AppConnectionProvider.OctopusDeploy),
    methods: z.nativeEnum(OctopusDeployConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OctopusDeploy] }));
