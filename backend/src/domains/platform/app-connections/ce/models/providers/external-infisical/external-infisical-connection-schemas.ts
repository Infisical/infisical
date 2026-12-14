import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { ExternalInfisicalConnectionMethod } from "./external-infisical-connection-enums";

export const ExternalInfisicalConnectionMachineIdentityCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .url("Instance URL must be a valid URL")
    .min(1, "Instance URL is required")
    .max(512, "Instance URL cannot exceed 512 characters"),
  machineIdentityClientId: z
    .string()
    .trim()
    .uuid("Machine Identity Client ID must be a valid UUID")
    .min(1, "Machine Identity Client ID is required"),
  machineIdentityClientSecret: z
    .string()
    .trim()
    .min(1, "Machine Identity Client Secret is required")
    .max(512, "Machine Identity Client Secret cannot exceed 512 characters")
});

const BaseExternalInfisicalConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.ExternalInfisical)
});

export const ExternalInfisicalConnectionSchema = BaseExternalInfisicalConnectionSchema.extend({
  method: z.literal(ExternalInfisicalConnectionMethod.MachineIdentityUniversalAuth),
  credentials: ExternalInfisicalConnectionMachineIdentityCredentialsSchema
});

export const SanitizedExternalInfisicalConnectionSchema = z.discriminatedUnion("method", [
  BaseExternalInfisicalConnectionSchema.extend({
    method: z.literal(ExternalInfisicalConnectionMethod.MachineIdentityUniversalAuth),
    credentials: ExternalInfisicalConnectionMachineIdentityCredentialsSchema.pick({
      instanceUrl: true,
      machineIdentityClientId: true
    })
  }).describe(
    JSON.stringify({
      title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ExternalInfisical]} (Machine Identity - Universal Auth)`
    })
  )
]);

export const ValidateExternalInfisicalConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(ExternalInfisicalConnectionMethod.MachineIdentityUniversalAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.ExternalInfisical).method),
    credentials: ExternalInfisicalConnectionMachineIdentityCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.ExternalInfisical).credentials
    )
  })
]);

export const CreateExternalInfisicalConnectionSchema = ValidateExternalInfisicalConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.ExternalInfisical)
);

export const UpdateExternalInfisicalConnectionSchema = z
  .object({
    credentials: ExternalInfisicalConnectionMachineIdentityCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.ExternalInfisical).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.ExternalInfisical));

export const ExternalInfisicalConnectionListItemSchema = z
  .object({
    name: z.literal("Infisical"),
    app: z.literal(AppConnectionProvider.ExternalInfisical),
    methods: z.nativeEnum(ExternalInfisicalConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.ExternalInfisical] }));
