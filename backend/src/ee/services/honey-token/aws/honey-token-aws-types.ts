import { z } from "zod";

import { HONEY_TOKENS } from "@app/lib/api-docs";

import { HoneyTokenManagedBy } from "../honey-token-enums";

// Defaults to the organization's own account because that is how every token was created before
// instance-managed tokens existed, so callers that do not send it keep the same behaviour.
export const AwsHoneyTokenCreateConfigSchema = z
  .object({
    managedBy: z
      .nativeEnum(HoneyTokenManagedBy)
      .default(HoneyTokenManagedBy.Organization)
      .describe(HONEY_TOKENS.CONFIG.managedBy)
  })
  .default({});

export type TAwsHoneyTokenCreateConfig = z.infer<typeof AwsHoneyTokenCreateConfigSchema>;

export const AwsHoneyTokenRowConfigSchema = z.object({ managedBy: z.nativeEnum(HoneyTokenManagedBy) });

export const AwsHoneyTokenCredentialsSchema = z.object({
  accessKeyId: z.string(),
  secretAccessKey: z.string()
});

export type TAwsHoneyTokenCredentials = z.infer<typeof AwsHoneyTokenCredentialsSchema>;

export const AwsHoneyTokenDecryptedCredentialsSchema = AwsHoneyTokenCredentialsSchema.extend({
  iamUserName: z.string()
});

export type TAwsHoneyTokenDecryptedCredentials = z.infer<typeof AwsHoneyTokenDecryptedCredentialsSchema>;
