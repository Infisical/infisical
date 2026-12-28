import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { DenoDeployConnectionMethod } from "../../models/providers/deno-deploy/deno-deploy-connection-enums";
import {
  BaseDenoDeployConnectionSchema,
  DenoDeployConnectionAccessTokenCredentialsSchema,
  ValidateDenoDeployConnectionCredentialsSchema
} from "../../models/providers/deno-deploy/deno-deploy-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedDenoDeployConnectionSchema = z.discriminatedUnion("method", [
  BaseDenoDeployConnectionSchema.extend({
    method: z.literal(DenoDeployConnectionMethod.AccessToken),
    credentials: DenoDeployConnectionAccessTokenCredentialsSchema.pick({ organizationId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.DenoDeploy]} (Access Token)` }))
]);

export const CreateDenoDeployConnectionSchema = ValidateDenoDeployConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.DenoDeploy)
);

export const UpdateDenoDeployConnectionSchema = z
  .object({
    credentials: DenoDeployConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.DenoDeploy).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.DenoDeploy));

export const DenoDeployConnectionListItemSchema = z
  .object({
    name: z.literal("Deno Deploy"),
    app: z.literal(AppConnectionProvider.DenoDeploy),
    methods: z.nativeEnum(DenoDeployConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.DenoDeploy] }));
