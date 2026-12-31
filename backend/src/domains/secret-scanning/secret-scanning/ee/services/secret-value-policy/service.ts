import type { TSecretValuePolicyPath } from "../../models/secret-value-policy";

// The operator's PARAMS_FOLDER_SECRET_DETECTION_* settings.
export type TSecretValuePolicySettings = {
  isEnabled: boolean;
  paths?: TSecretValuePolicyPath[];
  entropy: number;
};

export type TAssertSecretValuesAllowedInput = {
  projectId: string;
  secretPath: string;
  secrets: { secretKey: string; secretValue: string }[];
  // Values the project lets through.
  ignoreValues: string[];
};

export type TSecretValuePolicyService = {
  // Throws RuleViolationError named SecretPolicyViolation when the folder is for parameters and a value looks like a
  // secret. No permission check: the caller is saving the secrets and already checked.
  assertSecretValuesAllowed(input: TAssertSecretValuesAllowedInput): Promise<void>;
};
