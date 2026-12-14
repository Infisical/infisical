import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { PortainerConnectionMethod } from "./portainer-connection-enums";

export const PortainerConnectionApiTokenCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .min(1, "Instance URL required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.PORTAINER.instanceUrl),
  apiToken: z
    .string()
    .trim()
    .min(1, "API token required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.PORTAINER.apiToken)
});

const BasePortainerConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Portainer)
});

export const PortainerConnectionSchema = z.discriminatedUnion("method", [
  BasePortainerConnectionSchema.extend({
    method: z.literal(PortainerConnectionMethod.ApiToken),
    credentials: PortainerConnectionApiTokenCredentialsSchema
  })
]);

export const SanitizedPortainerConnectionSchema = z.discriminatedUnion("method", [
  BasePortainerConnectionSchema.extend({
    method: z.literal(PortainerConnectionMethod.ApiToken),
    credentials: PortainerConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Portainer]} (API Token)` }))
]);

export const ValidatePortainerConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(PortainerConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Portainer).method),
    credentials: PortainerConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Portainer).credentials
    )
  })
]);

export const CreatePortainerConnectionSchema = ValidatePortainerConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Portainer, { supportsGateways: true })
);

export const UpdatePortainerConnectionSchema = z
  .object({
    credentials: PortainerConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Portainer).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Portainer, { supportsGateways: true }));

export const PortainerConnectionListItemSchema = z
  .object({
    name: z.literal("Portainer"),
    app: z.literal(AppConnectionProvider.Portainer),
    methods: z.nativeEnum(PortainerConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Portainer] }));
