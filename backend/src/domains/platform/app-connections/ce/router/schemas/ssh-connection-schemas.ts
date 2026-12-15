import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { SshConnectionMethod } from "../../models/providers/ssh/ssh-connection-enums";
import {
  SshConnectionPasswordCredentialsSchema,
  SshConnectionSshKeyCredentialsSchema,
  SshConnectionConfigurationSchema,
  ValidateSshConnectionCredentialsSchema
} from "../../models/providers/ssh/ssh-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

// Create connection schema
export const CreateSshConnectionSchema = ValidateSshConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.SSH, {
    supportsGateways: true
  })
);

// Update connection schema
export const UpdateSshConnectionSchema = z
  .object({
    credentials: z
      .union([SshConnectionPasswordCredentialsSchema, SshConnectionSshKeyCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.SSH).credentials),
    configuration: SshConnectionConfigurationSchema.optional()
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.SSH, {
      supportsGateways: true
    })
  );

// Base connection schema
const BaseSshConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.SSH)
});

// Sanitized credentials schema (excludes sensitive fields)
const SanitizedSshConnectionCredentialsSchema = z.object({
  host: z.string(),
  port: z.number(),
  username: z.string()
});

// Sanitized schema (excludes sensitive fields) - must be discriminated union for router compatibility
export const SanitizedSshConnectionSchema = z.discriminatedUnion("method", [
  BaseSshConnectionSchema.extend({
    method: z.literal(SshConnectionMethod.Password),
    credentials: SanitizedSshConnectionCredentialsSchema,
    configuration: SshConnectionConfigurationSchema.optional()
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.SSH]} (Password)` })),
  BaseSshConnectionSchema.extend({
    method: z.literal(SshConnectionMethod.SshKey),
    credentials: SanitizedSshConnectionCredentialsSchema,
    configuration: SshConnectionConfigurationSchema.optional()
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.SSH]} (SSH Key)` }))
]);

// List item schema
export const SshConnectionListItemSchema = z
  .object({
    name: z.literal("SSH"),
    app: z.literal(AppConnectionProvider.SSH),
    methods: z.nativeEnum(SshConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.SSH] }));
