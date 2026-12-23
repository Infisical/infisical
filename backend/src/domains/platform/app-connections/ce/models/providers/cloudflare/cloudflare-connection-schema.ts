import z from "zod";

import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { CloudflareConnectionMethod } from "./cloudflare-connection-enum";

const accountIdCharacterValidator = characterValidator([
  CharacterType.AlphaNumeric,
  CharacterType.Underscore,
  CharacterType.Hyphen
]);

export const CloudflareConnectionApiTokenCredentialsSchema = z.object({
  accountId: z
    .string()
    .trim()
    .min(1, "Account ID required")
    .max(256, "Account ID cannot exceed 256 characters")
    .refine(
      (val) => accountIdCharacterValidator(val),
      "Account ID can only contain alphanumeric characters, underscores, and hyphens"
    ),
  apiToken: z.string().trim().min(1, "API token required").max(256, "API token cannot exceed 256 characters")
});

export const BaseCloudflareConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Cloudflare)
});

export const CloudflareConnectionSchema = BaseCloudflareConnectionSchema.extend({
  method: z.literal(CloudflareConnectionMethod.APIToken),
  credentials: CloudflareConnectionApiTokenCredentialsSchema
});

export const ValidateCloudflareConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(CloudflareConnectionMethod.APIToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Cloudflare).method),
    credentials: CloudflareConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Cloudflare).credentials
    )
  })
]);
