import z from "zod";

import { AppConnections } from "../../../../ce/models/app-connection-api-docs";
import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import { BaseAppConnectionSchema } from "../../../../ce/models/app-connection-schemas";
import { ChefConnectionMethod } from "./chef-connection-enums";

export const ChefConnectionUserKeyCredentialsSchema = z.object({
  serverUrl: z
    .string()
    .trim()
    .url("Valid Chef Server URL required")
    .optional()
    .describe(AppConnections.CREDENTIALS.CHEF.serverUrl),
  orgName: z
    .string()
    .trim()
    .min(1, "Organization name required")
    .max(256, "Organization name cannot exceed 256 characters")
    .describe(AppConnections.CREDENTIALS.CHEF.orgName),
  userName: z
    .string()
    .trim()
    .min(1, "User name required")
    .max(256, "User name cannot exceed 256 characters")
    .describe(AppConnections.CREDENTIALS.CHEF.userName),
  privateKey: z
    .string()
    .trim()
    .min(1, "Private key required")
    .max(16384, "Private key cannot exceed 16384 characters")
    .describe(AppConnections.CREDENTIALS.CHEF.privateKey),
  dataBagSecret: z
    .string()
    .trim()
    .min(1, "Data bag secret cannot be empty")
    .max(4096, "Data bag secret cannot exceed 4096 characters")
    .optional()
    .describe(AppConnections.CREDENTIALS.CHEF.dataBagSecret)
});

export const BaseChefConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Chef) });

export const ChefConnectionSchema = BaseChefConnectionSchema.extend({
  method: z.literal(ChefConnectionMethod.UserKey),
  credentials: ChefConnectionUserKeyCredentialsSchema
});

export const ValidateChefConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(ChefConnectionMethod.UserKey).describe(AppConnections.CREATE(AppConnectionProvider.Chef).method),
    credentials: ChefConnectionUserKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Chef).credentials
    )
  })
]);
