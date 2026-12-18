import { z } from "zod";

import {
  CodeSigningPolicyInputsSchema,
  CodeSigningPolicyRequestDataSchema,
  CodeSigningPolicySchema,
  CodeSigningRequestGrantSchema,
  CodeSigningRequestScopeInputSchema,
  CodeSigningScopeSchema
} from "./code-signing-policy-schemas";

export type TCodeSigningPolicy = z.infer<typeof CodeSigningPolicySchema>;
export type TCodeSigningPolicyInputs = z.infer<typeof CodeSigningPolicyInputsSchema>;

export type TCodeSigningRequestData = z.infer<typeof CodeSigningPolicyRequestDataSchema>;

export type TCodeSigningGrantAttributes = z.infer<typeof CodeSigningRequestGrantSchema>["attributes"];

export type TCodeSigningScope = z.infer<typeof CodeSigningScopeSchema>;
export type TCodeSigningRequestScopeInput = z.infer<typeof CodeSigningRequestScopeInputSchema>;
