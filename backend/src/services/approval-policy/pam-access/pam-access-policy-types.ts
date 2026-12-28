import { z } from "zod";

import {
  PamAccessGrantAttributesSchema,
  PamAccessPolicyConstraintsSchema,
  PamAccessPolicyInputsSchema,
  PamAccessPolicyRequestDataSchema
} from "./pam-access-policy-schemas";

// Policy
// Callers inside the server can leave the access type out.
export type TPamAccessPolicyInputs = z.input<typeof PamAccessPolicyInputsSchema>;
export type TPamAccessPolicyConstraints = z.infer<typeof PamAccessPolicyConstraintsSchema>;

// Request
export type TPamAccessRequestData = z.infer<typeof PamAccessPolicyRequestDataSchema>;

export type TPamAccessGrantAttributes = z.infer<typeof PamAccessGrantAttributesSchema>;
