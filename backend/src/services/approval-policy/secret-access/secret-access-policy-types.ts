import { z } from "zod";

import {
  SecretAccessPolicyConstraintsSchema,
  SecretAccessPolicyInputsSchema,
  SecretAccessPolicyRequestDataSchema
} from "./secret-access-policy-schemas";

export type TSecretAccessPolicyInputs = z.infer<typeof SecretAccessPolicyInputsSchema>;
export type TSecretAccessPolicyConstraints = z.infer<typeof SecretAccessPolicyConstraintsSchema>;

export type TSecretAccessRequestData = z.infer<typeof SecretAccessPolicyRequestDataSchema>;
