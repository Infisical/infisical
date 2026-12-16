import { z } from "zod";

import { formatCommaSeparatedPolicyValues } from "../../models/policy-values";

export const MAX_POLICY_CLAIM_ENTRIES = 50;

// jsonb has no width, so the request schema is the only bound here.
export const policyClaimsRecordSchema = z
  .record(z.string().max(255), z.string().max(1024))
  .refine((data) => Object.keys(data).length <= MAX_POLICY_CLAIM_ENTRIES, {
    message: `At most ${MAX_POLICY_CLAIM_ENTRIES} claims are allowed`
  })
  .transform((data) => {
    const formattedClaims: Record<string, string> = {};
    Object.keys(data).forEach((key) => {
      formattedClaims[key] = formatCommaSeparatedPolicyValues(data[key]);
    });
    return formattedClaims;
  });
