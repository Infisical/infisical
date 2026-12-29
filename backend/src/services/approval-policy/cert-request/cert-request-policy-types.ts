import { z } from "zod";

import {
  CertRequestPolicyConstraintsSchema,
  CertRequestPolicyInputsSchema,
  CertRequestPolicyRequestDataSchema,
  CertRequestPolicySchema
} from "./cert-request-policy-schemas";

export type TCertRequestPolicy = z.infer<typeof CertRequestPolicySchema>;
export type TCertRequestPolicyInputs = z.infer<typeof CertRequestPolicyInputsSchema>;
export type TCertRequestPolicyConstraints = z.infer<typeof CertRequestPolicyConstraintsSchema>;

export type TCertRequestRequestData = z.infer<typeof CertRequestPolicyRequestDataSchema>;
