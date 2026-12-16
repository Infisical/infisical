import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BasePortainerConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Portainer)
});

export const PortainerConnectionSchema = z.discriminatedUnion("method", [
  BasePortainerConnectionSchema.extend({
    method: z.literal(PortainerConnectionMethod.ApiToken),
    credentials: PortainerConnectionApiTokenCredentialsSchema
  })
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
