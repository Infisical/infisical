import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { OctopusDeployConnectionMethod } from "../../models/providers/octopus-deploy/octopus-deploy-connection-enums";
import {
  OctopusDeployConnectionApiKeyCredentialsSchema,
  ValidateOctopusDeployConnectionCredentialsSchema
} from "../../models/providers/octopus-deploy/octopus-deploy-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseOctopusDeployConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.OctopusDeploy)
});

export const SanitizedOctopusDeployConnectionSchema = z.discriminatedUnion("method", [
  BaseOctopusDeployConnectionSchema.extend({
    method: z.literal(OctopusDeployConnectionMethod.ApiKey),
    credentials: OctopusDeployConnectionApiKeyCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OctopusDeploy]} (API Key)` }))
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
