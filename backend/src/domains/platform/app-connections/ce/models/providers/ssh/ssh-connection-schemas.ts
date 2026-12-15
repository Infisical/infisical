import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { SshConnectionMethod } from "./ssh-connection-enums";

// Password method credentials schema
export const SshConnectionPasswordCredentialsSchema = z.object({
  host: z.string().trim().min(1, "Host required").describe(AppConnections.CREDENTIALS.SSH.host),
  port: z.coerce.number().int().min(1).max(65535).describe(AppConnections.CREDENTIALS.SSH.port),
  username: z.string().trim().min(1, "Username required").describe(AppConnections.CREDENTIALS.SSH.username),
  password: z.string().trim().min(1, "Password required").describe(AppConnections.CREDENTIALS.SSH.password)
});

// SSH Key method credentials schema
export const SshConnectionSshKeyCredentialsSchema = z.object({
  host: z.string().trim().min(1, "Host required").describe(AppConnections.CREDENTIALS.SSH.host),
  port: z.coerce.number().int().min(1).max(65535).describe(AppConnections.CREDENTIALS.SSH.port),
  username: z.string().trim().min(1, "Username required").describe(AppConnections.CREDENTIALS.SSH.username),
  privateKey: z.string().trim().min(1, "Private key required").describe(AppConnections.CREDENTIALS.SSH.privateKey),
  passphrase: z.string().trim().optional().describe(AppConnections.CREDENTIALS.SSH.passphrase)
});

// Configuration schema for SSH-specific settings
export const SshConnectionConfigurationSchema = z.object({
  blockedUsers: z.string().trim().optional().describe(AppConnections.CREDENTIALS.SSH.blockedUsers)
});

// Validation schema for credentials - top-level method discrimination
export const ValidateSshConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(SshConnectionMethod.Password).describe(AppConnections.CREATE(AppConnectionProvider.SSH).method),
    credentials: SshConnectionPasswordCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.SSH).credentials
    ),
    configuration: SshConnectionConfigurationSchema.optional()
  }),
  z.object({
    method: z.literal(SshConnectionMethod.SshKey).describe(AppConnections.CREATE(AppConnectionProvider.SSH).method),
    credentials: SshConnectionSshKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.SSH).credentials
    ),
    configuration: SshConnectionConfigurationSchema.optional()
  })
]);

// Base connection schema
const BaseSshConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.SSH)
});

// Full connection schema
export const SshConnectionSchema = z.intersection(
  BaseSshConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(SshConnectionMethod.Password),
      credentials: SshConnectionPasswordCredentialsSchema,
      configuration: SshConnectionConfigurationSchema.optional()
    }),
    z.object({
      method: z.literal(SshConnectionMethod.SshKey),
      credentials: SshConnectionSshKeyCredentialsSchema,
      configuration: SshConnectionConfigurationSchema.optional()
    })
  ])
);
