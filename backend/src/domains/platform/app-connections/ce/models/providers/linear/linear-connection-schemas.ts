import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { LinearConnectionMethod } from "./linear-connection-enums";

export const LinearConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(1, "API key required")
    .max(1024, "API key cannot exceed 1024 characters")
    .describe(AppConnections.CREDENTIALS.LINEAR.apiKey)
});

// Read from Linear when the key is validated, to reject links and replacement keys from other workspaces
const LinearConnectionStoredCredentialsSchema = LinearConnectionApiKeyCredentialsSchema.extend({
  workspaceId: z.string().optional(),
  workspaceUrlKey: z.string().optional()
});

export const BaseLinearConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Linear)
});

export const LinearConnectionSchema = BaseLinearConnectionSchema.extend({
  method: z.literal(LinearConnectionMethod.ApiKey),
  credentials: LinearConnectionStoredCredentialsSchema
});

export const ValidateLinearConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(LinearConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Linear).method),
    credentials: LinearConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Linear).credentials
    )
  })
]);
