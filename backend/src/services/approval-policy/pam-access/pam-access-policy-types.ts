import { z } from "zod";

import {
  PamAccessGrantAttributesSchema,
  PamAccessPolicyConstraintsSchema,
  PamAccessPolicyInputsSchema,
  PamAccessPolicyRequestDataSchema
} from "./pam-access-policy-schemas";

// Policy
export type TPamAccessPolicyInputs = z.infer<typeof PamAccessPolicyInputsSchema>;
export type TPamAccessPolicyConstraints = z.infer<typeof PamAccessPolicyConstraintsSchema>;

// Request
export type TPamAccessRequestData = z.infer<typeof PamAccessPolicyRequestDataSchema>;

export type TPamAccessGrantAttributes = z.infer<typeof PamAccessGrantAttributesSchema>;
