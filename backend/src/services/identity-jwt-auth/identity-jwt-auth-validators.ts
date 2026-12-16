import { z } from "zod";

import {
  formatCommaSeparatedPolicyValues,
  policyClaimsRecordSchema
} from "@app/services/identity/identity-auth-policy-values";

export const validateJwtAuthAudiencesField = z
  .string()
  .trim()
  .max(255)
  .default("")
  .transform(formatCommaSeparatedPolicyValues);

export const validateJwtBoundClaimsField = policyClaimsRecordSchema;
