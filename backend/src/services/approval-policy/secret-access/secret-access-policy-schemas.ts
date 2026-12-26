import { z } from "zod";

export const SecretAccessPolicyConstraintsSchema = z.object({
  allowedSelfApprovals: z.boolean(),
  requestExpirationTime: z.string().nullable(),
  maxTimePeriod: z.string().nullable().default(null),
  requireJustification: z.boolean().default(false)
});

export const SecretAccessPolicyRequestDataSchema = z.object({
  permissions: z.unknown(),
  isTemporary: z.boolean(),
  temporaryRange: z.string().nullable()
});

export const SecretAccessPolicyInputsSchema = z.object({
  envId: z.string().uuid(),
  secretPath: z.string(),
  permissions: z.unknown(),
  isTemporary: z.boolean()
});
